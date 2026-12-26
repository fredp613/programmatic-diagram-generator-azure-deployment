#!/usr/bin/env python3
"""The drawing is written where WE say, however the model opens the Diagram.

The output path used to be injected into the generated source with a regex
that required a non-empty quoted title:

    with Diagram("Checkout", filename="...", show=False)

The model also writes `with Diagram("")` and `with Diagram(graph_attr=...)`,
and production logs have 42 and 21 of those respectively. Neither matches, so
no filename was injected, graphviz wrote the drawing under its own default
name, and the run died at the very end with "Image not created" — having
actually rendered the diagram. Two of five OIDC diagrams failed this way.

It is set in ThemedDiagram.__init__ now, which every generated `Diagram(...)`
goes through whatever its arguments look like. No model calls: this renders
four shapes with graphviz and checks a PNG lands at the path asked for.
"""
import os
import sys
import tempfile

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'scripts'))
import generate_diagram as G                                    # noqa: E402

HEAD = 'from diagrams import Diagram\nfrom diagrams.aws.compute import EC2\n'
BODY = '    EC2("web")\n'

CASES = {
    'empty title':          HEAD + 'with Diagram("", show=False):\n' + BODY,
    'no title at all':      HEAD + 'with Diagram(graph_attr={"pad":"0.5"}, show=False):\n' + BODY,
    'apostrophe in title':  HEAD + 'with Diagram("The App\'s Flow", show=False):\n' + BODY,
    'ordinary title':       HEAD + 'with Diagram("Checkout", show=False):\n' + BODY,
    'filename of its own':  HEAD + 'with Diagram("X", filename="/tmp/not-here", show=False):\n' + BODY,
}

def main():
    workdir = tempfile.mkdtemp(prefix='output-path-')
    failures = 0
    for name, code in CASES.items():
        target = os.path.join(workdir, name.replace(' ', '_').replace("'", ''))
        try:
            G.execute_diagram_code(code, target, 'default')
            written = os.path.exists(target + '.png')
        except Exception as error:                              # noqa: BLE001
            print('  FAIL %-22s raised %s' % (name, str(error)[:60]))
            failures += 1
            continue
        if written:
            print('  ok   %-22s png at the path we asked for' % name)
        else:
            print('  FAIL %-22s no png at %s.png' % (name, target))
            failures += 1
    print('\n%d of %d shapes wrote their drawing where asked'
          % (len(CASES) - failures, len(CASES)))
    return 1 if failures else 0

if __name__ == '__main__':
    sys.exit(main())
