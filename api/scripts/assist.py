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
        # The SDK's default is two retries with exponential backoff, which on a
        # 429 spends about two minutes before raising — longer than the caller's
        # own timeout, so the rate limit was reported to the user as a timeout.
        # One retry covers a transient blip and still fails well inside it.
        max_retries=int(os.getenv('AZURE_OPENAI_MAX_RETRIES', '1')),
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


DATA_PROMPT = """You are helping someone turn a table they just imported into
figures for a report.

You are given the column names, what kind of data each holds, and a few sample
rows. Suggest between two and four figures that would actually be worth putting
in a document - not every combination that is possible.

Rules you must follow, because the renderer enforces them:
- labelColumn must be ONE column name from the list, exactly as given.
- valueColumns must be column names from the list whose kind is "number".
- chartType must be one of: bar, stacked-bar, line, area, pie, donut.
- Use line or area ONLY when the label column is a date or an ordered sequence.
- Use pie or donut ONLY for parts of one whole, with at most 7 labels, and only
  one value column.
- Never suggest a chart that needs a column that is not in the list.

For each suggestion give a short title a reader would understand, one sentence
saying what it shows and why it is worth showing, and the fields above.

Also write one short paragraph, "readout", saying what stands out in this data
- the largest and smallest, any trend, anything that looks like an error such
  as a gap or an outlier. Say only what the sample rows support. If the sample
  is too small to say anything, say that instead of inventing a finding.

Reply with ONLY JSON:
{"readout": "...", "suggestions": [
  {"title": "...", "why": "...", "chartType": "bar",
   "labelColumn": "...", "valueColumns": ["..."]}
]}"""


def data_suggest(payload):
    """Suggest figures for an imported table.

    Every suggestion is checked against the real columns before it is
    returned. A chart naming a column that is not there, or a numeric series
    that is not numeric, would render empty - so it is dropped here rather
    than shown to the user as something they can accept.
    """
    columns = payload.get('columns') or []
    rows = payload.get('rows') or []
    names = [c.get('name') for c in columns if c.get('name')]
    numeric = {c.get('name') for c in columns if c.get('kind') == 'number'}
    ordered = {c.get('name') for c in columns if c.get('kind') in ('date', 'number')}
    if not names:
        return {'readout': '', 'suggestions': []}

    sample = rows[:12]
    described = ', '.join(
        f"{c.get('name')} ({c.get('kind')})" for c in columns if c.get('name'))

    user = (
        f"Columns: {described}\n"
        f"Total rows: {payload.get('rowCount', len(rows))}\n"
        f"Sample rows (as lists, in column order):\n"
        + '\n'.join(json.dumps(r, default=str) for r in sample)
    )
    if payload.get('instruction'):
        user += f"\n\nWhat they asked for: {payload['instruction'][:1000]}"

    data = ask(DATA_PROMPT, user) or {}

    valid_types = {'bar', 'stacked-bar', 'line', 'area', 'pie', 'donut'}
    out = []
    for item in (data.get('suggestions') or [])[:4]:
        if not isinstance(item, dict):
            continue
        label = item.get('labelColumn')
        values = [v for v in (item.get('valueColumns') or []) if v in numeric]
        kind = item.get('chartType')
        if label not in names or not values or kind not in valid_types:
            continue
        # A line or area over an unordered category is a chart that implies a
        # trend the data does not have.
        if kind in ('line', 'area') and label not in ordered and label in numeric:
            kind = 'bar'
        if kind in ('pie', 'donut'):
            if len(values) > 1 or len(rows) > 7:
                kind = 'bar'
        out.append({
            'title': str(item.get('title') or 'Figure')[:120],
            'why': str(item.get('why') or '')[:400],
            'chartType': kind,
            'labelColumn': label,
            'valueColumns': values[:6],
        })

    return {
        'readout': str(data.get('readout') or '')[:1200],
        'suggestions': out,
    }


COMPOSE_PROMPT = """You are laying out a report for someone who described what
they want in plain words.

Reply with a list of blocks, in the order they should appear. The only block
types that exist are:

  {"type":"cover","eyebrow":"...","title":"...","subtitle":"...","client":"..."}
  {"type":"toc","title":"Contents"}
  {"type":"heading","level":1,"text":"..."}       level 1 is a numbered section
  {"type":"heading","level":2,"text":"..."}       level 2 is a subsection
  {"type":"text","body":"..."}                    blank line between paragraphs
  {"type":"callout","tone":"info|good|warn|bad","title":"...","body":"..."}
  {"type":"diagram","caption":"..."}              a placeholder to fill in
  {"type":"chart","title":"...","caption":"..."}  a placeholder to fill in
  {"type":"table","caption":"..."}                a placeholder to fill in
  {"type":"image","caption":"..."}                a placeholder to fill in
  {"type":"pagebreak"}

Write the real prose for every text block - a heading with "TBD" under it is
no use to anyone.

Do NOT number your headings. The renderer numbers sections itself, so a
heading written as "1. Introduction" comes out as "1. 1. Introduction". Diagram, chart, table and image blocks are placeholders: the
user picks what goes in them, so give each a caption saying what belongs there.

Use no other type and no other field. Reply with ONLY JSON:
{"summary":"one sentence on the shape you chose","blocks":[...]}"""


def report_compose(payload):
    """Draft a whole document from a description.

    The blocks come back as the same shapes the builder stores, and anything
    the renderer does not know is dropped here - the browser never has to
    guess what an unknown block means.
    """
    allowed = {'cover', 'toc', 'heading', 'text', 'callout',
               'diagram', 'chart', 'table', 'image', 'pagebreak'}
    # The model numbers headings however often it is told not to, and the
    # renderer numbers sections itself - so strip any leading number here
    # rather than ship "1. 1. Introduction".
    # A bare number is NOT stripped: "1990 revenue review" is a heading, not
    # a numbered section. It has to carry a section marker - a trailing dot or
    # bracket, or a dotted sequence like 2.1.
    lead_number = re.compile(r'^\s*(?:\d+(?:\.\d+)+[.)]?|\d+[.)])\s+')
    # "Diagram: the payments flow" reads as "Figure 1 - Diagram: the payments
    # flow" once the renderer adds the label.
    lead_label = re.compile(r'^\s*(?:diagram|chart|figure|table|image)\s*[:\-]\s*',
                            re.IGNORECASE)
    user = f"What they want: {str(payload.get('instruction') or '')[:4000]}"
    if payload.get('existing'):
        user += ("\n\nThe document already contains, in order: "
                 + ', '.join(str(b)[:40] for b in payload['existing'][:40]))
    if payload.get('history'):
        user = history_text(payload['history']) + "\n\n" + user

    data = ask(COMPOSE_PROMPT, user) or {}
    blocks = []
    for raw in (data.get('blocks') or [])[:80]:
        if not isinstance(raw, dict):
            continue
        kind = raw.get('type')
        if kind not in allowed:
            continue
        block = {'type': kind}
        for field in ('title', 'subtitle', 'eyebrow', 'client', 'text',
                      'body', 'caption', 'tone'):
            if raw.get(field):
                value = str(raw[field])[:8000]
                if field == 'text' and kind == 'heading':
                    value = lead_number.sub('', value)
                if field == 'caption':
                    value = lead_label.sub('', value)
                block[field] = value
        if kind == 'heading':
            block['level'] = 2 if raw.get('level') == 2 else 1
        if kind == 'callout' and block.get('tone') not in ('info', 'good', 'warn', 'bad'):
            block['tone'] = 'info'
        blocks.append(block)

    return {
        'summary': str(data.get('summary') or '')[:600],
        'blocks': blocks,
        'noChange': not blocks,
    }


PLAN_PROMPT = """You are reading a document and proposing the set of diagrams
someone should get out of it, plus the reports worth writing.

You are given the document's text (possibly only its first part), the diagram
styles this renderer supports, and the report types it can write.

WHAT COUNTS AS DRAWABLE. Ask one question of the text: does it describe two or
more things that ACT ON each other - that contain, feed, call, move, trigger,
report to or depend on one another? If it does, draw it, whatever kind of
document it is and however informal. It does NOT have to be software, and it
does NOT have to be a formal design document. A page describing the original
Pong - the dials moving the paddles, the paddles deflecting the ball, the ball
crossing the goal line and incrementing the score, the loop that drives all of
it - passes that test easily: draw it. So do a business process, a network, an
org structure, a machine, a recipe, a data model, a game's rules.

A list does NOT pass that test, however long or detailed, because its items do
not act on each other. A CV or resume is a list: roles held one after another,
achievements, skills, schools. A chronology of someone's jobs is not a set of
connected components, and neither is an invoice's line items, a price list, a
news story or a letter. Order in time alone is not a relationship. Do not draw
an org chart out of one person's career, or a flowchart out of a bulleted list.

Propose between THREE and EIGHT diagrams. Fewer is better than padding: each one
must answer a different question a reader would actually ask, and a short
document honestly supports fewer - propose two, or even one, rather than
splitting one subject into five thin views. A good set for a system design
document is something like the context it sits in, the runtime components, the
data stores and what flows between them, the request path for the main
transaction, and the deployment or network shape - but take the set from THIS
document, not from that list. For a document that is not a system design, take
the set from what the document is about: the parts and how they connect, the
order things happen in, who or what is responsible for each piece.

For each diagram give:
- title: a short name a reader would recognise.
- prompt: the instruction the diagram generator will receive. Write it as a
  plain-English description of the thing to draw, naming the actual components
  and the connections between them, as they appear in the document. This is the
  only thing the generator sees, so it must stand alone - do not write "as
  described above" or refer to the document.
- style: ONE id from the styles list, exactly as given.
- why: one sentence on what this diagram tells a reader that the others do not.

Then propose ONE to THREE reports, each with a type id from the report types
list and a title.

Rules, because the rest of the system enforces them:
- style must be one of the given ids, spelled exactly.
- report type must be one of the given type ids, spelled exactly.
- Name only components the document actually mentions. If the document is thin,
  propose fewer diagrams rather than inventing a system around it.
- Return an empty list of diagrams when nothing in the text acts on anything
  else: a CV or resume, a letter, an invoice, a price list, a news story, a poem,
  a bare list of any kind. Apply the test above honestly in BOTH directions -
  not being a system design document is not a reason to refuse, and being long
  and professional is not a reason to accept. When you do refuse, say in
  "summary" what the document actually is, in one or two plain sentences, and do
  not lecture the reader about what it is not.

Also give:
- name: a short project name taken from the document.
- summary: two or three sentences on what the document describes, in your own
  words, so the person can see you read the right thing.

If you are given a PREVIOUS PLAN and an INSTRUCTION, the instruction is the
person telling you what to change about that plan. Return the whole plan again
with the change made - keep every diagram they did not ask you to change,
including its prompt and style, exactly as it was. Do not renumber, reword or
"improve" the rest.

Reply with ONLY JSON:
{"name": "...", "summary": "...",
 "diagrams": [{"title": "...", "prompt": "...", "style": "aws", "why": "..."}],
 "reports": [{"type": "architecture", "title": "..."}]}"""


MAX_DIAGRAMS = 8
MAX_REPORTS = 3
# Kept in step with MAX_PLAN_CHARS in api/routes/assist.js, which refuses a
# longer document outright with a message naming the limit. This clip is the
# backstop for the paths that do not go through that route. Set it BELOW that
# refusal and a document is accepted and then quietly cut here instead, which
# is the failure the refusal exists to avoid.
DOC_BUDGET = int(os.getenv('AZURE_OPENAI_PLAN_DOC_CHARS', '120000'))


def _report_type_ids():
    """The report types this build can actually write, from the one JSON file
    that defines them - not a copy. describe_diagram.py already loads it."""
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import describe_diagram                      # noqa: PLC0415 - deliberate
    return describe_diagram.REPORT_TYPES


def project_plan(payload):
    """Propose a project - N diagrams and the reports - from a document.

    Nothing here generates a diagram. The plan is cheap: one model call, whose
    result the user accepts, refines or dismisses. Generating first would bill
    the subscription for renders of a proposal that may be thrown away.

    Every style and report type the model returns is checked against what this
    build can render, because the user is being offered a button that will act
    on it. An unknown style would fail at argparse AFTER they accepted.
    """
    text = (payload.get('text') or '').strip()
    if not text:
        return {'name': '', 'summary': '', 'diagrams': [], 'reports': [],
                'note': 'There was no readable text in that document.'}

    styles, _themes = _catalogue()
    types = _report_type_ids()
    type_ids = sorted(types.keys())

    # The document can be far longer than the context budget. Take the head,
    # which is where a design document states what it is, and say so plainly
    # rather than letting the model pretend it read all of it.
    doc = text[:DOC_BUDGET]
    clipped = len(text) > DOC_BUDGET

    parts = [
        'Diagram styles: ' + ', '.join(styles),
        'Report types: ' + ', '.join(type_ids),
    ]
    if clipped:
        parts.append('NOTE: this is the first part of a longer document.')

    # Refining re-reads the document rather than working from the plan alone, so
    # a change like "add one for the auth path" can name real components instead
    # of inventing them from the previous titles.
    previous = payload.get('previous')
    instruction = str(payload.get('instruction') or '').strip()[:2000]
    if previous and instruction:
        parts.append('\nPREVIOUS PLAN:\n' + json.dumps(previous)[:12000])
        parts.append('\nINSTRUCTION: ' + instruction)
    elif instruction:
        parts.append('\nThe person also said: ' + instruction)

    parts.append('\nDOCUMENT:\n' + doc)
    data = ask(PLAN_PROMPT, '\n'.join(parts))
    if not isinstance(data, dict):
        return {'name': '', 'summary': '', 'diagrams': [], 'reports': [],
                'note': 'The model did not return a plan.'}

    style_set = set(styles)
    diagrams = []
    for raw in (data.get('diagrams') or [])[:MAX_DIAGRAMS]:
        if not isinstance(raw, dict):
            continue
        title = str(raw.get('title') or '').strip()
        prompt = str(raw.get('prompt') or '').strip()
        if not title or not prompt:
            continue
        style = str(raw.get('style') or '').strip()
        if style not in style_set:
            # A style this build cannot render would fail at argparse after the
            # user accepted the plan. Fall back rather than drop the diagram.
            style = 'aws' if 'aws' in style_set else sorted(style_set)[0]
        diagrams.append({
            'title': title[:120],
            'prompt': prompt[:1200],
            'style': style,
            'why': str(raw.get('why') or '').strip()[:300],
        })

    reports = []
    seen_types = set()
    for raw in (data.get('reports') or [])[:MAX_REPORTS]:
        if not isinstance(raw, dict):
            continue
        rtype = str(raw.get('type') or '').strip()
        if rtype not in types or rtype in seen_types:
            continue
        seen_types.add(rtype)
        reports.append({
            'type': rtype,
            'title': (str(raw.get('title') or '').strip()
                      or types[rtype].get('title') or rtype)[:120],
        })
    if diagrams and not reports:
        # A project with diagrams and no report is a plan the user cannot act
        # on in full; architecture is the type that fits any system.
        fallback = 'architecture' if 'architecture' in types else type_ids[0]
        reports = [{'type': fallback,
                    'title': types[fallback].get('title') or fallback}]

    out = {
        'name': str(data.get('name') or '').strip()[:120],
        'summary': str(data.get('summary') or '').strip()[:1200],
        'diagrams': diagrams,
        'reports': reports,
    }
    if clipped:
        out['note'] = ('Only the first %d characters of that document were read.'
                       % DOC_BUDGET)
    if not diagrams:
        out.setdefault(
            'note',
            'Nothing in that document looked like a system worth drawing.')
    return out


MODES = {
    'diagram-options': diagram_options,
    'diagram-revise': diagram_revise,
    'report-edit': report_edit,
    'data-suggest': data_suggest,
    'report-compose': report_compose,
    'project-plan': project_plan,
}


def friendly(error):
    """Azure's own wording, for the errors a user can act on.

    "Error code: 429 - Your requests to gpt-5-nano for gpt-5-nano in canadaeast
    have exceeded token rate limit" is true and useless to the person who
    uploaded a document: it names a deployment they have never heard of and
    says nothing about what to do. The raw text still goes to stderr, where it
    is wanted.
    """
    text = str(error)
    if '429' in text or 'rate limit' in text.lower():
        return ('The model is at its rate limit just now. Wait a minute and try '
                'again, or use a shorter document.')
    if 'DefaultAzureCredential' in text or 'failed to retrieve a token' in text:
        return 'This server could not reach the model service.'
    return text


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
        print(json.dumps({'success': False, 'error': friendly(error)}))
        sys.exit(1)


if __name__ == '__main__':
    main()
