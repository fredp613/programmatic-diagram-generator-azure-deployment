#!/usr/bin/env python3
"""The AI helper behind the chat panels.

Three jobs, one script because they share a client, a JSON contract and a
"never trust what comes back" habit:

  --mode diagram-options   plain English  ->  the generator's settings
  --mode diagram-revise    an instruction ->  a rewritten diagram prompt
  --mode report-edit       an instruction ->  a set of proposed text changes

Nothing here changes anything. Every mode returns a PROPOSAL that the user
accepts, declines or argues with; applying it is the webapp's job. That is the
whole point of the feature, so it is enforced here by the script simply having
no way to write.

Input is a JSON file, never argv: it carries user text and, for report-edit, a
whole report. stdout is one JSON object; stderr is debug - the same contract
the Node layer expects from generate_diagram.py.

    assist.py --input-file /tmp/a.json --mode diagram-revise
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
MAX_COMPLETION = int(os.getenv('AZURE_OPENAI_ASSIST_MAX_TOKENS', '8000'))


def _catalogue():
    """The styles and themes the renderer actually supports.

    Read from generate_diagram.py rather than listed again here. The style list
    already exists in three places and a drifting copy silently broke azure
    diagrams once; a suggestion naming a style this build cannot render would
    fail at argparse, after the user accepted it.
    """
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import generate_diagram                      # noqa: PLC0415 - deliberate
    return sorted(generate_diagram.VALID_CLASSES), sorted(generate_diagram.THEMES)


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


def extract_json(raw):
    """The model is asked for a bare object; take one out of a fence anyway."""
    text = (raw or '').strip()
    fence = re.search(r'```(?:json)?\s*(.*?)```', text, re.S)
    if fence:
        text = fence.group(1).strip()
    start, end = text.find('{'), text.rfind('}')
    if start == -1 or end == -1:
        raise ValueError('model returned no JSON object')
    return json.loads(text[start:end + 1])


def ask(system, user):
    client = _client()
    response = client.chat.completions.create(
        model=AZURE_DEPLOYMENT,
        max_completion_tokens=MAX_COMPLETION,
        reasoning_effort=REASONING_EFFORT,
        response_format={'type': 'json_object'},
        messages=[
            {'role': 'system', 'content': system},
            {'role': 'user', 'content': user},
        ],
    )
    choice = response.choices[0]
    print(f'DEBUG: finish={choice.finish_reason} '
          f'tokens={response.usage.completion_tokens}', file=sys.stderr)
    if not choice.message.content:
        raise RuntimeError(
            f'model returned no content (finish_reason={choice.finish_reason})')
    return extract_json(choice.message.content)


def history_text(history, limit=8):
    """The last few turns, so "make it shorter" knows what "it" was."""
    turns = [h for h in (history or []) if isinstance(h, dict)][-limit:]
    if not turns:
        return ''
    lines = []
    for t in turns:
        who = 'User' if t.get('role') == 'user' else 'Assistant'
        lines.append(f"{who}: {str(t.get('text', ''))[:600]}")
    return '\n\nThe conversation so far:\n' + '\n'.join(lines)


# ---------------------------------------------------------------------------
# 1. plain English -> generator settings
# ---------------------------------------------------------------------------

OPTIONS_PROMPT = """You turn a plain-English description of a diagram into the \
settings a diagram generator needs. The user should not have to know what the \
options mean.

Return ONLY a JSON object:

{
  "title": "a short title for the diagram, 2-6 words",
  "prompt": "the description, rewritten so a diagram generator can act on it: \
name the components, say which connects to which, and group them where the user \
implied grouping. Keep the user's own intent and add nothing they did not ask \
for.",
  "style": "one of the style ids given to you",
  "theme": "one of the theme ids given to you",
  "diagramType": "python or drawio",
  "reasoning": "one short sentence saying why you chose that style, addressed to \
the user"
}

Choosing the style:
- Name a specific cloud only when the user names it or names its services.
- An organisation chart, reporting lines, teams or people: "orgchart".
- A business process, decisions and steps: "flowchart".
- Software architecture with no named vendor: "generic".
- Use "drawio" for diagramType only if the user asks for something editable in \
draw.io; otherwise "python".

If the description is too vague to draw, still return your best attempt and say \
so in "reasoning"."""


def diagram_options(payload):
    styles, themes = _catalogue()
    description = str(payload.get('description', ''))[:8000]

    user = (
        f'Available style ids: {", ".join(styles)}\n'
        f'Available theme ids: {", ".join(themes)}\n\n'
        f'The user wants:\n{description}'
        + history_text(payload.get('history'))
    )
    data = ask(OPTIONS_PROMPT, user)

    # The model picked from a list; make sure it really did. A style the
    # renderer does not know makes argparse reject the whole generation.
    if data.get('style') not in styles:
        data['style'] = 'generic' if 'generic' in styles else (styles[0] if styles else 'generic')
        data['reasoning'] = (data.get('reasoning') or '') + \
            ' (Fell back to a generic icon set.)'
    if data.get('theme') not in themes:
        data['theme'] = 'corporate' if 'corporate' in themes else (themes[0] if themes else 'corporate')
    if data.get('diagramType') not in ('python', 'drawio'):
        data['diagramType'] = 'python'
    data['prompt'] = str(data.get('prompt') or description)[:20000]
    data['title'] = str(data.get('title') or 'Untitled diagram')[:120]
    return data


# ---------------------------------------------------------------------------
# 2. "change the diagram like this" -> a new prompt
# ---------------------------------------------------------------------------

REVISE_PROMPT = """You help someone change a diagram by describing the change in \
plain English. You are given the description the current diagram was generated \
from, a list of what is actually on it, and what the user now wants.

Produce the description the generator should be given to draw the NEW version. \
It must describe the whole diagram, not just the change: the generator starts \
from nothing.

Return ONLY a JSON object:

{
  "prompt": "the full description of the new diagram",
  "title": "a short title for the new version, 2-6 words",
  "summary": "one or two sentences, addressed to the user, saying what will \
change - name the components you are adding, removing or reconnecting",
  "changes": ["one short line per change, e.g. 'Adds Redis between the API and \
the database'"],
  "unchanged": true or false
}

Rules:
- Keep everything the user did not ask you to change. Carry every existing \
component into the new description unless they asked for it to go.
- If the request does not describe a change to the diagram (a question, or \
something you cannot draw), set "unchanged" to true, leave "prompt" as the \
current description, and use "summary" to answer them or say what you need."""


def diagram_revise(payload):
    graph = payload.get('graph') or {}
    components = [n.get('label') for n in graph.get('nodes', [])]
    groups = [c.get('label') for c in graph.get('clusters', []) if c.get('label')]
    edges = []
    labels = {n.get('id'): n.get('label') for n in graph.get('nodes', [])}
    for e in graph.get('edges', [])[:200]:
        edges.append(f"{labels.get(e.get('source'), '?')} -> {labels.get(e.get('target'), '?')}")

    user = (
        f"The current diagram was generated from this description:\n"
        f"{str(payload.get('currentPrompt', ''))[:8000]}\n\n"
        f"What is actually drawn:\n"
        f"  components: {', '.join(components) or 'none'}\n"
        f"  groups: {', '.join(groups) or 'none'}\n"
        f"  connections:\n    " + '\n    '.join(edges[:120]) + "\n\n"
        f"The user now wants:\n{str(payload.get('instruction', ''))[:4000]}"
        + history_text(payload.get('history'))
    )
    data = ask(REVISE_PROMPT, user)
    data['prompt'] = str(data.get('prompt') or payload.get('currentPrompt') or '')[:20000]
    data['title'] = str(data.get('title') or '')[:120]
    data['summary'] = str(data.get('summary') or '')[:2000]
    data['changes'] = [str(c)[:300] for c in (data.get('changes') or [])][:20]
    data['unchanged'] = bool(data.get('unchanged'))
    return data


# ---------------------------------------------------------------------------
# 3. "change the report like this" -> proposed edits
# ---------------------------------------------------------------------------

EDIT_PROMPT = """You help someone edit a written report by saying what they want \
in plain English. You are given the report's current text and their request.

Return ONLY a JSON object:

{
  "summary": "one or two sentences, addressed to the user, describing what you \
propose to change",
  "edits": [
    {"path": "the exact path string from the list you were given",
     "value": "the new text for that field",
     "why": "a few words on what changed"}
  ],
  "noChange": true or false
}

Rules:
- Only use paths from the list you were given. Never invent one.
- "value" is the complete replacement text for that field, not a diff.
- For a field that is a list, "value" must be an array of strings.
- Change only what the request calls for. Do not touch a field just because \
you could improve it.
- Preserve the facts: you may rewrite how something reads, but never invent a \
component, a number or a relationship that is not already in the report.
- If the request is a question rather than an edit, set "noChange" to true, \
return an empty "edits" list, and answer them in "summary"."""


def flatten(content, prefix='', out=None, depth=0):
    """The editable text fields of a report, as path -> value.

    Mirrors the dotted paths the browser editor writes back, so an edit the
    model proposes lands on exactly the field the user could have typed into.
    """
    if out is None:
        out = {}
    if depth > 6:
        return out
    TEXT_KEYS = {'title', 'subtitle', 'executiveSummary', 'narrative', 'intro',
                 'role', 'detail', 'considerations', 'purpose', 'name'}
    LIST_KEYS = {'responsibilities', 'risks', 'steps'}

    if isinstance(content, dict):
        for key, value in content.items():
            path = f'{prefix}{key}'
            if key in TEXT_KEYS and isinstance(value, str):
                out[path] = value
            elif key in LIST_KEYS and isinstance(value, list) and \
                    all(isinstance(v, str) for v in value):
                out[path] = value
            elif isinstance(value, (dict, list)):
                flatten(value, path + '.', out, depth + 1)
    elif isinstance(content, list):
        for i, value in enumerate(content):
            if isinstance(value, (dict, list)):
                flatten(value, f'{prefix}{i}.', out, depth + 1)
    return out


def report_edit(payload):
    content = payload.get('content') or {}
    fields = flatten(content)

    # Long fields are truncated in the prompt only; the model returns a whole
    # replacement, so a truncated view would make it rewrite from a fragment.
    # Instead, send the fields in full but cap how many go at once.
    items = []
    budget = 60000
    for path, value in fields.items():
        text = json.dumps(value)
        if budget - len(text) < 0:
            break
        budget -= len(text)
        items.append({'path': path, 'current': value})

    user = (
        f"The report's editable fields:\n{json.dumps(items, indent=1)}\n\n"
        f"The user asks:\n{str(payload.get('instruction', ''))[:4000]}"
        + history_text(payload.get('history'))
    )
    data = ask(EDIT_PROMPT, user)

    known = set(fields.keys())
    clean = []
    for edit in (data.get('edits') or []):
        if not isinstance(edit, dict):
            continue
        path = edit.get('path')
        if path not in known:
            continue                      # a path we did not offer is dropped
        value = edit.get('value')
        current = fields[path]
        if isinstance(current, list):
            if isinstance(value, str):
                value = [line for line in value.split('\n') if line.strip()]
            if not isinstance(value, list):
                continue
            value = [str(v)[:2000] for v in value][:40]
        else:
            if isinstance(value, list):
                value = '\n'.join(str(v) for v in value)
            if not isinstance(value, str):
                continue
            value = value[:20000]
        if value == current:
            continue                      # nothing to show the user
        clean.append({'path': path, 'before': current, 'after': value,
                      'why': str(edit.get('why') or '')[:200]})

    return {
        'summary': str(data.get('summary') or '')[:2000],
        'edits': clean[:60],
        'noChange': bool(data.get('noChange')) or not clean,
    }


MODES = {
    'diagram-options': diagram_options,
    'diagram-revise': diagram_revise,
    'report-edit': report_edit,
}


def main():
    parser = argparse.ArgumentParser(description='AI helper for diagrams and reports')
    parser.add_argument('--input-file', required=True,
                        help='Path to the JSON payload (never argv: user text)')
    parser.add_argument('--mode', required=True, choices=sorted(MODES))
    args = parser.parse_args()

    try:
        with open(args.input_file, 'r', encoding='utf-8') as fh:
            payload = json.load(fh)
        result = MODES[args.mode](payload)
        print(json.dumps({'success': True, 'result': result}))
    except Exception as error:                      # noqa: BLE001 - reported as JSON
        print(f'ERROR: {error}', file=sys.stderr)
        print(json.dumps({'success': False, 'error': str(error)}))
        sys.exit(1)


if __name__ == '__main__':
    main()
