#!/usr/bin/env python3
"""Write the prose for a diagram report.

Takes the structured graph that graph_export.py produced and asks the model for
the words a reader needs: what the thing as a whole does, how a request moves
through it, and what every single artifact on the canvas is for. The report
generator turns that into a document; nothing here renders anything.

Input is a JSON file (never argv: a graph with inlined icons is far past any
argv limit, and the prompt inside it is attacker-controlled).

    describe_diagram.py --graph-file /tmp/g.json [--report-type architecture]

stdout is one JSON object; stderr is debug, matching the contract the Node layer
already expects from generate_diagram.py.
"""

import argparse
import json
import os
import re
import sys

from openai import AzureOpenAI
from azure.identity import DefaultAzureCredential, get_bearer_token_provider

AZURE_ENDPOINT = os.getenv('AZURE_OPENAI_ENDPOINT', '')
AZURE_DEPLOYMENT = os.getenv('AZURE_OPENAI_DEPLOYMENT', 'gpt-5-nano')
AZURE_API_VERSION = os.getenv('AZURE_OPENAI_API_VERSION', '2024-12-01-preview')
REASONING_EFFORT = os.getenv('AZURE_OPENAI_REASONING_EFFORT', 'low')
# Prose for a 20-node diagram is a lot more output than a code block, so this
# has its own budget rather than sharing the renderer's.
MAX_COMPLETION = int(os.getenv('AZURE_OPENAI_REPORT_MAX_TOKENS', '16000'))


def _client():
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


REPORT_TYPES = {
    'architecture': {
        'title': 'Architecture Overview',
        'focus': 'the architecture: components, responsibilities, interfaces, data flow, '
                 'and the decisions the shape of the diagram implies',
    },
    'build-book': {
        'title': 'Build Book',
        'focus': 'how this would actually be built and stood up: what each component is, '
                 'the order it is provisioned in, what it depends on, and what an engineer '
                 'needs to know to deploy it',
    },
    'system-design': {
        'title': 'System Design Guide',
        'focus': 'the design: responsibilities, scaling and failure behaviour, the data path, '
                 'and the trade-offs each component represents',
    },
    'security-review': {
        'title': 'Security Review',
        'focus': 'the security posture: trust boundaries, where data crosses them, '
                 'authentication and authorisation points, and the exposure each component carries',
    },
    'operations': {
        'title': 'Operations Runbook',
        'focus': 'running it: what each component does in production, how it fails, '
                 'what to watch, and what an operator does when it breaks',
    },
}


def compact_graph(graph):
    """The shape of the drawing, without the megabytes of inlined icons."""
    cluster_names = {c['id']: c.get('label') or '' for c in graph.get('clusters', [])}
    nodes = []
    for n in graph.get('nodes', []):
        nodes.append({
            'id': n.get('id'),
            'label': n.get('label'),
            'type': n.get('kindLabel') or n.get('kind'),
            'provider': n.get('provider'),
            'group': cluster_names.get(n.get('cluster')) or None,
        })
    by_id = {n['id']: n for n in nodes}
    edges = []
    for e in graph.get('edges', []):
        s, t = by_id.get(e.get('source')), by_id.get(e.get('target'))
        if s and t:
            edges.append({
                'from': s['label'], 'to': t['label'], 'label': e.get('label') or ''
            })
    return {
        'title': graph.get('title'),
        'groups': [c.get('label') for c in graph.get('clusters', []) if c.get('label')],
        'nodes': nodes,
        'connections': edges,
    }


SYSTEM_PROMPT = """You are a principal solutions architect writing the prose for a \
technical report about an architecture diagram. You are given the exact contents of \
the diagram as structured data.

Write for an engineer or architect who has not seen this system before. Be specific \
and concrete. Explain what things DO and WHY they are placed where they are, not what \
their vendor marketing says. Never invent a component that is not in the data, and \
never contradict the connections you are given.

Return ONLY a JSON object, no markdown fence, with exactly these keys:

{
  "title": "a short, specific report title for this system",
  "subtitle": "one line describing the system",
  "executiveSummary": "2-3 sentences a non-engineer can follow",
  "narrative": "4-8 paragraphs separated by \\n\\n, explaining in detail what the \
diagram depicts: the purpose of the system, how the pieces fit together, how a \
typical request or record travels through it end to end, and what the grouping of \
components means. This is the heart of the report - be thorough.",
  "groups": [{"name": "exact group name from the data", "purpose": "what this grouping \
represents and why these components sit together"}],
  "artifacts": [{
    "id": "the exact id from the data",
    "role": "a short phrase naming this component's job, e.g. 'Public entry point'",
    "detail": "2-4 sentences: what this specific component is, what it does in THIS \
system, and what it talks to. Reference the actual connections.",
    "responsibilities": ["3-5 short bullet phrases"],
    "considerations": "one or two sentences on what to watch: scaling, failure, cost, \
or security, whichever genuinely matters for this component here"
  }],
  "flows": [{"name": "short flow name", "steps": ["step 1", "step 2", "..."]}],
  "risks": ["3-5 short, specific observations about risk, gaps or things the diagram \
leaves unanswered"]
}

There must be exactly one entry in "artifacts" for EVERY node given to you, using its \
exact id. Do not skip any. Do not add any."""


def extract_json(text):
    """The model usually returns clean JSON; occasionally it fences it."""
    text = (text or '').strip()
    if text.startswith('```'):
        text = re.sub(r'^```(?:json)?\s*', '', text)
        text = re.sub(r'\s*```$', '', text)
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        start, end = text.find('{'), text.rfind('}')
        if start >= 0 and end > start:
            return json.loads(text[start:end + 1])
        raise


def describe(graph, report_type='architecture', extra_instructions=''):
    spec = REPORT_TYPES.get(report_type, REPORT_TYPES['architecture'])
    compact = compact_graph(graph)

    user_prompt = (
        f"This is a {spec['title']}. Focus on {spec['focus']}.\n\n"
        f"The diagram was generated from this request: {graph.get('title') or 'n/a'}\n\n"
        f"Diagram contents:\n{json.dumps(compact, indent=1)}\n\n"
        f"There are {len(compact['nodes'])} nodes, so \"artifacts\" must have exactly "
        f"{len(compact['nodes'])} entries."
    )
    if extra_instructions:
        user_prompt += f"\n\nAdditional instructions from the user:\n{extra_instructions}"

    client = _client()
    response = client.chat.completions.create(
        model=AZURE_DEPLOYMENT,
        max_completion_tokens=MAX_COMPLETION,
        reasoning_effort=REASONING_EFFORT,
        response_format={'type': 'json_object'},
        messages=[
            {'role': 'system', 'content': SYSTEM_PROMPT},
            {'role': 'user', 'content': user_prompt},
        ],
    )
    choice = response.choices[0]
    usage = response.usage
    print(f"DEBUG: finish={choice.finish_reason} "
          f"completion_tokens={getattr(usage, 'completion_tokens', '?')}", file=sys.stderr)

    content = choice.message.content
    if not content:
        raise RuntimeError(
            f"model returned no content (finish_reason={choice.finish_reason}); "
            f"raise AZURE_OPENAI_REPORT_MAX_TOKENS or lower AZURE_OPENAI_REASONING_EFFORT"
        )

    data = extract_json(content)

    # The report must describe every node even if the model skipped one, so fill
    # gaps rather than rendering a document with holes in it.
    described = {a.get('id'): a for a in data.get('artifacts', []) if isinstance(a, dict)}
    merged = []
    for node in graph.get('nodes', []):
        found = described.get(node.get('id')) or {}
        merged.append({
            'id': node.get('id'),
            'label': node.get('label'),
            'kind': node.get('kind'),
            'kindLabel': node.get('kindLabel'),
            'provider': node.get('provider'),
            'category': node.get('category'),
            'icon': node.get('icon'),
            'role': found.get('role') or (node.get('kindLabel') or 'Component'),
            'detail': found.get('detail') or
                      f"{node.get('label')} is a {node.get('kindLabel') or 'component'} "
                      f"in this architecture.",
            'responsibilities': found.get('responsibilities') or [],
            'considerations': found.get('considerations') or '',
            'generated': bool(found),
        })
    data['artifacts'] = merged
    data['reportType'] = report_type
    data['reportTypeTitle'] = spec['title']
    missing = sum(1 for a in merged if not a['generated'])
    if missing:
        print(f"DEBUG: {missing} of {len(merged)} artifacts had no model text; "
              f"filled with a fallback", file=sys.stderr)
    return data


def main():
    parser = argparse.ArgumentParser(description='Write report prose for a diagram')
    parser.add_argument('--graph-file', required=True, help='Path to the graph JSON')
    parser.add_argument('--report-type', default='architecture',
                        choices=sorted(REPORT_TYPES.keys()))
    parser.add_argument('--instructions', default='', help='Extra user instructions')
    args = parser.parse_args()

    try:
        with open(args.graph_file, 'r', encoding='utf-8') as fh:
            graph = json.load(fh)
        result = describe(graph, args.report_type, args.instructions)
        print(json.dumps({'success': True, 'report': result}))
    except Exception as exc:
        print(f"DEBUG: describe failed: {exc}", file=sys.stderr)
        print(json.dumps({'success': False, 'error': str(exc)}))
        sys.exit(1)


if __name__ == '__main__':
    main()
