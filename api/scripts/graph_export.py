"""Turn a rendered `diagrams` Diagram into a structured graph.

The PNG the renderer has always produced is a picture: you cannot drag a node in
it, click a service to find out what it is, or build a legend from it. Graphviz
has already worked out a good layout by the time the PNG is written, so rather
than lay the graph out a second time in the browser we ask graphviz for the same
drawing as JSON (`-Tjson`), which carries every node's position, label and icon,
every cluster's bounding box and nesting, and every edge's endpoints.

The result is a self-contained document: icons are inlined as data URIs, so a
report saved to disk still renders with no network and no server.

Positions come back in points with the origin at the BOTTOM left, which is
graphviz's convention and the opposite of SVG's. Everything is converted here,
once, so nothing downstream has to remember it.
"""

import base64
import json
import re
from pathlib import Path

# node id -> what the generated code actually asked for. Graphviz only knows the
# icon's file path; the Python class name ("Lambda", "Dynamodb") is what a reader
# recognises, so it is captured at construction time and matched up afterwards.
_NODE_META = {}

_PT_PER_INCH = 72.0


def install_node_recorder():
    """Record the class of every diagrams Node as it is constructed."""
    import diagrams

    if getattr(diagrams.Node, '_graph_export_installed', False):
        return

    original = diagrams.Node.__init__

    def recording_init(self, label="", **kwargs):
        original(self, label, **kwargs)
        try:
            _NODE_META[self._id] = {
                'cls': type(self).__name__,
                'provider': getattr(self, '_provider', None),
                'category': getattr(self, '_type', None),
            }
        except Exception:
            # Never let bookkeeping break a render.
            pass

    diagrams.Node.__init__ = recording_init
    diagrams.Node._graph_export_installed = True


def reset_recorder():
    _NODE_META.clear()


def _icon_data_uri(path, cache):
    """Base64 an icon once and reuse it for every node that shares it."""
    if not path:
        return None
    if path in cache:
        return cache[path]
    try:
        raw = Path(path).read_bytes()
    except Exception:
        cache[path] = None
        return None
    suffix = Path(path).suffix.lower()
    mime = 'image/svg+xml' if suffix == '.svg' else 'image/png'
    cache[path] = f"data:{mime};base64,{base64.b64encode(raw).decode('ascii')}"
    return cache[path]


def _humanise(name):
    """"APIGateway" -> "API Gateway"; "api-gateway" -> "Api Gateway"."""
    if not name:
        return None
    if '-' in name or '_' in name:
        return ' '.join(w.capitalize() for w in re.split(r'[-_]', name))
    # Split camel case without breaking runs of capitals (APIGateway, ELB).
    spaced = re.sub(r'(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])', ' ', name)
    return spaced


def _kind_from_icon(image_path):
    """Fall back to the icon path when the class was not recorded."""
    if not image_path:
        return {}
    parts = Path(image_path).parts
    try:
        i = parts.index('resources')
    except ValueError:
        return {}
    tail = parts[i + 1:]
    out = {}
    if len(tail) >= 1:
        out['provider'] = tail[0]
    if len(tail) >= 2:
        out['category'] = tail[1]
    if tail:
        out['cls'] = Path(tail[-1]).stem
    return out


def build_graph(diagram, title=None, theme='default'):
    """Return a JSON-ready graph for the browser, or None if it cannot be built.

    Never raises: a diagram that renders to PNG must still be returned to the
    user even if the interactive view cannot be produced for it.
    """
    try:
        raw = diagram.dot.pipe(format='json').decode('utf-8')
        doc = json.loads(raw)
    except Exception:
        return None

    try:
        bb = [float(v) for v in doc.get('bb', '0,0,0,0').split(',')]
        width, height = bb[2] - bb[0], bb[3] - bb[1]

        def flip(y):
            return height - (y - bb[1])

        objects = doc.get('objects', [])
        icon_cache = {}
        nodes, clusters = [], []
        index_to_node = {}

        for idx, obj in enumerate(objects):
            name = obj.get('name', '')
            if name.startswith('cluster'):
                cb = [float(v) for v in obj.get('bb', '0,0,0,0').split(',')]
                clusters.append({
                    'index': idx,
                    'id': name,
                    'label': obj.get('label') or '',
                    'x': cb[0] - bb[0],
                    'y': flip(cb[3]),
                    'width': cb[2] - cb[0],
                    'height': cb[3] - cb[1],
                    'nodes': list(obj.get('nodes', [])),
                    'subgraphs': list(obj.get('subgraphs', [])),
                    'fill': obj.get('bgcolor'),
                    'stroke': obj.get('pencolor'),
                })
                continue

            pos = obj.get('pos')
            if not pos:
                continue
            px, py = [float(v) for v in pos.split(',')]
            w = float(obj.get('width', 1)) * _PT_PER_INCH
            h = float(obj.get('height', 1)) * _PT_PER_INCH
            image = obj.get('image')
            meta = dict(_kind_from_icon(image))
            meta.update({k: v for k, v in _NODE_META.get(name, {}).items() if v})

            node = {
                'index': idx,
                'id': name,
                'label': obj.get('label') or '',
                'x': px - bb[0],
                'y': flip(py),
                'width': w,
                'height': h,
                'icon': _icon_data_uri(image, icon_cache),
                'kind': meta.get('cls'),
                'kindLabel': _humanise(meta.get('cls')),
                'provider': meta.get('provider'),
                'category': meta.get('category'),
                'cluster': None,
            }
            nodes.append(node)
            index_to_node[idx] = node

        # Innermost cluster wins, so a node in a nested cluster is attributed to
        # the inner one rather than to every ancestor.
        by_index = {c['index']: c for c in clusters}

        def depth(cluster, seen=None):
            seen = seen or set()
            if cluster['index'] in seen:
                return 0
            seen.add(cluster['index'])
            parents = [c for c in clusters if cluster['index'] in c['subgraphs']]
            return 1 + max((depth(p, seen) for p in parents), default=0)

        for cluster in sorted(clusters, key=depth):
            for node_index in cluster['nodes']:
                node = index_to_node.get(node_index)
                if node is not None:
                    node['cluster'] = cluster['id']

        edges = []
        for e in doc.get('edges', []):
            tail = index_to_node.get(e.get('tail'))
            head = index_to_node.get(e.get('head'))
            if not tail or not head:
                continue
            edges.append({
                'source': tail['id'],
                'target': head['id'],
                'label': e.get('label') or e.get('xlabel') or '',
                'style': e.get('style') or '',
                'color': e.get('color') or '',
            })

        # One legend entry per distinct kind of thing in the drawing.
        legend, seen_kinds = [], {}
        for node in nodes:
            key = node.get('kind') or node.get('label')
            if not key or key in seen_kinds:
                if key in seen_kinds:
                    seen_kinds[key]['count'] += 1
                continue
            entry = {
                'kind': key,
                'label': node.get('kindLabel') or _humanise(key),
                'icon': node.get('icon'),
                'provider': node.get('provider'),
                'category': node.get('category'),
                'count': 1,
            }
            seen_kinds[key] = entry
            legend.append(entry)

        for cluster in clusters:
            cluster.pop('index', None)
            cluster.pop('nodes', None)
            cluster.pop('subgraphs', None)
        for node in nodes:
            node.pop('index', None)

        return {
            'title': title or doc.get('label') or '',
            'theme': theme,
            'width': width,
            'height': height,
            'rankdir': doc.get('rankdir', 'LR'),
            'nodes': nodes,
            'clusters': clusters,
            'edges': edges,
            'legend': sorted(legend, key=lambda e: (-e['count'], e['label'] or '')),
        }
    except Exception:
        return None
