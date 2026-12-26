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
from pathlib import Path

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


def _load_report_types():
    """The report types, from the one file the API and the webapp also read.

    Keeping the list in a single JSON file is deliberate: the diagram styles are
    declared in three places and drifting copies silently broke azure diagrams.
    """
    path = Path(__file__).resolve().parent.parent / 'config' / 'report-types.json'
    with open(path, 'r', encoding='utf-8') as fh:
        doc = json.load(fh)
    return {
        t['id']: {
            'title': t['name'],
            'focus': t['focus'],
            'sections': t.get('sections', {}),
        }
        for t in doc['types']
    }


REPORT_TYPES = _load_report_types()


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


# The interface is bilingual, so the prose is too. A French reader given a French
# UI and an English report has a half-translated product; the model writes the
# whole document in their language instead. Component and service names stay as
# they are - "Azure Key Vault" is a product name, not a phrase to translate.
LANGUAGE_RULE = {
    'fr': (
        "\n\nWrite EVERY string in the JSON in French (Canadian French), including "
        "headings, summaries and body prose. Keep product, service and component "
        "names exactly as they appear in the data - 'Amazon S3', 'Azure Key Vault' "
        "and the node labels are names, not phrases to translate. Use French "
        "typography: a non-breaking space before : ; ! and ?, and « » for quotes."
    ),
}


def system_prompt(locale):
    """The system prompt for this reader's language."""
    return SYSTEM_PROMPT + LANGUAGE_RULE.get((locale or 'en')[:2], '')


def describe(graph, report_type='architecture', extra_instructions='', locale='en'):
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
            {'role': 'system', 'content': system_prompt(locale)},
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
    # Some report types want different headings ("Roles and responsibilities"
    # rather than "Artifact reference"); the builder reads these.
    if spec.get('sections'):
        data['sectionTitles'] = spec['sections']
    missing = sum(1 for a in merged if not a['generated'])
    if missing:
        print(f"DEBUG: {missing} of {len(merged)} artifacts had no model text; "
              f"filled with a fallback", file=sys.stderr)
    return data


OVERVIEW_PROMPT = """You are a principal solutions architect writing the opening of a \
report that covers SEVERAL diagrams belonging to one project. You are given the \
project's name and a summary of each diagram in it.

Write the part that ties them together. The individual diagrams are each described in \
their own chapter later in the document, so do NOT repeat per-component detail here. \
Explain what the project as a whole is, how the diagrams relate to one another, and \
what a reader should take away from them together.

Return ONLY a JSON object, no markdown fence, with exactly these keys:

{
  "title": "a report title for the project as a whole",
  "subtitle": "one line describing the project",
  "executiveSummary": "3-4 sentences a non-engineer can follow, covering the project, \
not one diagram",
  "narrative": "3-6 paragraphs separated by \\n\\n: what this project covers, how the \
diagrams fit together, where one depends on or feeds another, and what is consistent \
or inconsistent across them",
  "chapters": [{"diagram": "the exact diagram title given to you", "intro": "1-2 \
sentences introducing this diagram's chapter and saying why it is in this project"}],
  "risks": ["3-6 observations that only become visible across the whole set - \
duplication, a gap between two diagrams, an inconsistency, a shared dependency"]
}

There must be one entry in "chapters" for EVERY diagram given to you, using its exact \
title."""


def describe_project(project, diagrams, report_type='architecture',
                     extra_instructions='', locale='en'):
    """The cross-cutting part of a multi-diagram report.

    The per-diagram chapters come from describe() (or from reports already
    written); this only produces what cannot be derived from one diagram.
    """
    spec = REPORT_TYPES.get(report_type, REPORT_TYPES['architecture'])
    summary = []
    for d in diagrams:
        graph = d.get('graph') or {}
        summary.append({
            'title': d.get('title'),
            'components': [n.get('label') for n in graph.get('nodes', [])],
            'groups': [c.get('label') for c in graph.get('clusters', []) if c.get('label')],
            'connections': len(graph.get('edges', [])),
        })

    user_prompt = (
        f"Project: {project.get('name')}\n"
        f"{('Description: ' + project['description']) if project.get('description') else ''}\n"
        f"{('Client: ' + project['client']) if project.get('client') else ''}\n\n"
        f"This is a {spec['title']} covering {len(diagrams)} diagrams. "
        f"Focus on {spec['focus']}.\n\n"
        f"The diagrams:\n{json.dumps(summary, indent=1)}\n\n"
        f"\"chapters\" must have exactly {len(diagrams)} entries."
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
            {'role': 'system', 'content': OVERVIEW_PROMPT + LANGUAGE_RULE.get((locale or 'en')[:2], '')},
            {'role': 'user', 'content': user_prompt},
        ],
    )
    choice = response.choices[0]
    print(f"DEBUG: overview finish={choice.finish_reason}", file=sys.stderr)
    if not choice.message.content:
        raise RuntimeError(
            f"model returned no content (finish_reason={choice.finish_reason})")

    data = extract_json(choice.message.content)

    # Every diagram must get a chapter intro, even one the model skipped.
    intros = {c.get('diagram'): c.get('intro') for c in data.get('chapters', [])
              if isinstance(c, dict)}
    data['chapters'] = [
        {'diagram': d.get('title'), 'intro': intros.get(d.get('title')) or ''}
        for d in diagrams
    ]
    data['reportType'] = report_type
    data['reportTypeTitle'] = spec['title']
    if spec.get('sections'):
        data['sectionTitles'] = spec['sections']
    return data


def main():
    parser = argparse.ArgumentParser(description='Write report prose for a diagram')
    parser.add_argument('--graph-file', required=True, help='Path to the graph JSON')
    parser.add_argument('--report-type', default='architecture',
                        choices=sorted(REPORT_TYPES.keys()))
    parser.add_argument('--instructions', default='', help='Extra user instructions')
    parser.add_argument('--locale', default='en',
                        help="Reader's language: 'en' or 'fr'")
    parser.add_argument('--mode', default='diagram', choices=['diagram', 'project'],
                        help="'project' writes only the cross-cutting overview for a "
                             "multi-diagram report; the input file then holds "
                             "{project, diagrams:[{title, graph}]}")
    args = parser.parse_args()

    try:
        with open(args.graph_file, 'r', encoding='utf-8') as fh:
            payload = json.load(fh)
        if args.mode == 'project':
            result = describe_project(
                payload.get('project', {}), payload.get('diagrams', []),
                args.report_type, args.instructions, args.locale)
        else:
            result = describe(payload, args.report_type, args.instructions,
                              args.locale)
        print(json.dumps({'success': True, 'report': result}))
    except Exception as exc:
        print(f"DEBUG: describe failed: {exc}", file=sys.stderr)
        print(json.dumps({'success': False, 'error': str(exc)}))
        sys.exit(1)


if __name__ == '__main__':
    main()
