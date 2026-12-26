"""Turn a design document into plain text the model can read.

Two jobs, both of which are the dangerous part of the "propose a project from an
SDD" feature, so they live here together where they can be audited in one place:

  1. FETCHING a URL the user supplied. This process runs with a managed identity
     that holds Cognitive Services OpenAI User on the Foundry account, and Azure
     hands that identity's access token to anything inside the container that
     asks http://169.254.169.254/. A server-side fetch of an attacker-chosen URL
     is therefore not a privacy nicety, it is remote credential theft, and the
     guard below is the feature's load-bearing part.

     The guard validates the address the socket ACTUALLY connected to, after the
     TCP handshake and before any request is written. Checking the hostname, or
     even resolving it and checking that, is not enough: DNS can answer with a
     public address for the check and a private one microseconds later (DNS
     rebinding). getpeername() cannot be rebound. Redirects are followed by hand
     so every hop goes through the same check, because an open redirect to
     169.254.169.254 is the obvious way around a guard that only inspects the
     URL the user typed.

  2. EXTRACTING text from the bytes. PDF via pypdf (BSD, no dependencies). DOCX
     by hand, the way services/sheetReader.js reads xlsx: a .docx is a zip of
     XML, and the libraries that read it for you have had zip-traversal and
     prototype-pollution advisories. Nothing is written to disk and no entry
     name is ever used as a path.

Usage:  read_document.py --url <url>
        read_document.py --file <path> [--name <original filename>]
Prints a JSON object on stdout: {ok, text, kind, chars, truncated, source, note}
"""

import argparse
import html as html_mod
import http.client
import io
import ipaddress
import json
import os
import re
import socket
import ssl
import sys
import zipfile

MAX_BYTES = int(os.getenv('SDD_MAX_BYTES', str(12 * 1024 * 1024)))   # 12 MB
MAX_CHARS = int(os.getenv('SDD_MAX_CHARS', '400000'))
MAX_REDIRECTS = 4
CONNECT_TIMEOUT = 8.0
READ_TIMEOUT = 25.0
USER_AGENT = 'DiagramGenerator/1.0 (+document-import)'


class Refused(Exception):
    """The fetch was refused by us, not by the far end."""


# --------------------------------------------------------------- the guard ---

def _is_allowed_ip(raw):
    """True only for a global unicast address.

    ip_address().is_global is deliberately the primary test rather than a
    hand-written list of CIDRs: it already excludes loopback, link-local
    (169.254/16 and fe80::/10, which is where the metadata endpoint lives),
    every RFC1918 range, carrier-grade NAT, multicast, reserved and unspecified.
    The extra checks below cover the cases is_global alone has let through in
    the past: IPv4 mapped and 6to4/Teredo embedded addresses, where the outer
    address is global but the inner one is not.
    """
    try:
        ip = ipaddress.ip_address(raw)
    except ValueError:
        return False

    if ip.version == 6:
        # An IPv6 address can carry an IPv4 one inside it. ::ffff:169.254.169.254
        # is a global v6 address by the book and the metadata service by nature.
        inner = getattr(ip, 'ipv4_mapped', None) or getattr(ip, 'sixtofour', None)
        if inner is None and getattr(ip, 'teredo', None):
            inner = ip.teredo[1]
        if inner is not None:
            return _is_allowed_ip(str(inner))

    if not ip.is_global:
        return False
    # is_global is False for these already; stated again so the intent survives
    # a future change to ipaddress.
    if ip.is_loopback or ip.is_link_local or ip.is_private or ip.is_multicast:
        return False
    if ip.is_reserved or ip.is_unspecified:
        return False
    return True


def _guarded_connection(scheme, host, port):
    """An HTTP(S) connection that refuses a non-public peer.

    The check runs in connect(), after the socket is connected and before the
    request line is written, so what is validated is the address bytes will
    actually be sent to.
    """
    timeout = CONNECT_TIMEOUT

    def check(sock):
        try:
            peer = sock.getpeername()[0]
        except OSError as exc:
            raise Refused('could not read the peer address: %s' % exc)
        if not _is_allowed_ip(peer):
            raise Refused('that address is not a public one (%s)' % peer)
        return peer

    if scheme == 'https':
        ctx = ssl.create_default_context()

        class Guarded(http.client.HTTPSConnection):
            peer = None

            def connect(self):
                # Resolve and connect, then look at where we landed. Doing the
                # TLS handshake first would already have spoken to the host.
                self.sock = socket.create_connection(
                    (self.host, self.port), self.timeout, self.source_address)
                Guarded.peer = check(self.sock)
                if self._tunnel_host:
                    self._tunnel()
                self.sock = self._context.wrap_socket(
                    self.sock, server_hostname=self._tunnel_host or self.host)

        return Guarded(host, port, timeout=timeout, context=ctx)

    class GuardedPlain(http.client.HTTPConnection):
        peer = None

        def connect(self):
            self.sock = socket.create_connection(
                (self.host, self.port), self.timeout, self.source_address)
            GuardedPlain.peer = check(self.sock)

    return GuardedPlain(host, port, timeout=timeout)


def _split(url):
    m = re.match(r'^(https?)://([^/?#]+)([^#]*)', url, re.IGNORECASE)
    if not m:
        raise Refused('only http:// and https:// addresses can be fetched')
    scheme = m.group(1).lower()
    hostport = m.group(2)
    path = m.group(3) or '/'
    if '@' in hostport:
        # user:pass@host is a classic way to make a URL read as one host and
        # resolve as another. There is no reason to accept it here.
        raise Refused('the address must not carry credentials')
    if hostport.startswith('['):                      # [v6]:port
        host, _, rest = hostport.partition(']')
        host = host[1:]
        port = int(rest.lstrip(':')) if rest.lstrip(':') else (443 if scheme == 'https' else 80)
    else:
        host, _, p = hostport.partition(':')
        port = int(p) if p else (443 if scheme == 'https' else 80)
    if not host:
        raise Refused('the address has no host')
    return scheme, host, port, path


def fetch(url):
    """Fetch a URL, following redirects by hand so each hop is checked."""
    seen = []
    for hop in range(MAX_REDIRECTS + 1):
        scheme, host, port, path = _split(url)
        seen.append(url)
        conn = _guarded_connection(scheme, host, port)
        try:
            conn.request('GET', path, headers={
                'User-Agent': USER_AGENT,
                'Accept': '*/*',
                'Accept-Encoding': 'identity',   # so the size cap means bytes
                'Host': host if port in (80, 443) else '%s:%d' % (host, port),
            })
            conn.sock.settimeout(READ_TIMEOUT)
            res = conn.getresponse()

            if res.status in (301, 302, 303, 307, 308):
                nxt = res.getheader('Location') or ''
                if not nxt:
                    raise Refused('the server redirected without saying where')
                nxt = _absolutise(url, nxt)
                if hop >= MAX_REDIRECTS:
                    raise Refused('too many redirects')
                url = nxt
                continue

            if res.status >= 400:
                raise Refused('the server answered %d' % res.status)

            declared = res.getheader('Content-Length')
            if declared and declared.isdigit() and int(declared) > MAX_BYTES:
                raise Refused('that document is larger than the %d MB limit'
                              % (MAX_BYTES // (1024 * 1024)))

            body = res.read(MAX_BYTES + 1)
            if len(body) > MAX_BYTES:
                raise Refused('that document is larger than the %d MB limit'
                              % (MAX_BYTES // (1024 * 1024)))
            ctype = (res.getheader('Content-Type') or '').split(';')[0].strip().lower()
            return body, ctype, seen
        finally:
            conn.close()
    raise Refused('too many redirects')


def _absolutise(base, loc):
    if re.match(r'^https?://', loc, re.IGNORECASE):
        return loc
    if re.match(r'^[a-zA-Z][a-zA-Z0-9+.-]*:', loc):
        # file:, gopher:, data: and friends. Never follow one.
        raise Refused('the server redirected to a scheme that cannot be fetched')
    scheme, host, port, path = _split(base)
    root = '%s://%s%s' % (scheme, host, '' if port in (80, 443) else ':%d' % port)
    if loc.startswith('//'):
        return '%s:%s' % (scheme, loc)
    if loc.startswith('/'):
        return root + loc
    return root + re.sub(r'/[^/]*$', '/', path) + loc


# ----------------------------------------------------------- the extractors ---

def _sniff(data, ctype, name):
    low = (name or '').lower()
    if data[:4] == b'%PDF' or ctype == 'application/pdf' or low.endswith('.pdf'):
        return 'pdf'
    if data[:2] == b'PK' and (low.endswith('.docx') or 'wordprocessingml' in ctype
                              or _looks_like_docx(data)):
        return 'docx'
    if ctype in ('text/html', 'application/xhtml+xml') or low.endswith(('.html', '.htm')):
        return 'html'
    if low.endswith(('.md', '.markdown')) or ctype == 'text/markdown':
        return 'markdown'
    head = data[:2048].lstrip().lower()
    if head.startswith(b'<!doctype html') or head.startswith(b'<html'):
        return 'html'
    return 'text'


def _looks_like_docx(data):
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            return 'word/document.xml' in z.namelist()
    except Exception:
        return False


def _from_pdf(data):
    try:
        from pypdf import PdfReader
    except ImportError:
        raise Refused('this server cannot read PDFs (pypdf is not installed)')
    reader = PdfReader(io.BytesIO(data))
    if getattr(reader, 'is_encrypted', False):
        try:
            reader.decrypt('')          # some PDFs are "encrypted" with no password
        except Exception:
            raise Refused('that PDF is password-protected')
    out = []
    for page in reader.pages:
        try:
            out.append(page.extract_text() or '')
        except Exception:
            out.append('')              # one unreadable page must not lose the rest
    text = '\n\n'.join(out)
    if not text.strip():
        raise Refused(
            'that PDF has no text layer — it is probably a scan. Reading it would '
            'need OCR, which this server does not do.')
    return text


# A .docx is a zip. Only these two entries are ever read, matched against a
# fixed list; an entry name is never joined to a path, so a crafted name cannot
# escape anywhere, because nothing is written out at all.
DOCX_PARTS = ('word/document.xml', 'word/footnotes.xml')


def _from_docx(data):
    chunks = []
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        names = set(z.namelist())
        for part in DOCX_PARTS:
            if part not in names:
                continue
            info = z.getinfo(part)
            if info.file_size > MAX_BYTES:
                raise Refused('that document has an oversized part inside it')
            with z.open(info) as fh:
                chunks.append(fh.read(MAX_BYTES + 1).decode('utf-8', 'replace'))
    if not chunks:
        raise Refused('that file is a zip but not a Word document')
    xml = '\n'.join(chunks)
    # Paragraph and line breaks become newlines before the tags are stripped, or
    # the whole document comes back as one run-on line.
    xml = re.sub(r'</w:p\s*>', '\n', xml)
    xml = re.sub(r'<w:br\s*/?>', '\n', xml)
    xml = re.sub(r'<w:tab\s*/?>', '\t', xml)
    xml = re.sub(r'<[^>]+>', '', xml)
    return html_mod.unescape(xml)


def _from_html(data):
    text = data.decode('utf-8', 'replace')
    text = re.sub(r'(?is)<(script|style|noscript|svg|head)\b.*?</\1\s*>', ' ', text)
    text = re.sub(r'(?i)<(br|/p|/div|/li|/h[1-6]|/tr)\s*/?>', '\n', text)
    text = re.sub(r'<[^>]+>', ' ', text)
    text = html_mod.unescape(text)
    text = re.sub(r'[ \t\xa0]+', ' ', text)
    return re.sub(r'\n\s*\n\s*\n+', '\n\n', text)


def _looks_like_text(text):
    """Reject bytes that only decoded because 'replace' never fails.

    Anything that is not one of the recognised formats falls through to a utf-8
    decode with errors='replace', which turns a zip, an image or a random blob
    into a wall of U+FFFD rather than an error. Sending that to the model as
    somebody's design document wastes a paid call and returns nonsense, so it is
    caught here instead.
    """
    if not text:
        return False
    sample = text[:8000]
    bad = sum(1 for ch in sample
              if ch == '\ufffd' or (ord(ch) < 32 and ch not in '\t\n\r'))
    return (bad / len(sample)) < 0.08


def extract(data, ctype='', name=''):
    kind = _sniff(data, ctype, name)
    if kind == 'pdf':
        text = _from_pdf(data)
    elif kind == 'docx':
        text = _from_docx(data)
    elif kind == 'html':
        text = _from_html(data)
    else:
        text = data.decode('utf-8', 'replace')
        if not _looks_like_text(text):
            raise Refused('that file does not look like a text document — '
                          'PDF, Word, HTML, Markdown and plain text can be read')
    text = text.replace('\r\n', '\n').replace('\r', '\n')
    text = re.sub(r'\n{4,}', '\n\n\n', text).strip()
    truncated = len(text) > MAX_CHARS
    if truncated:
        text = text[:MAX_CHARS]
    return {'text': text, 'kind': kind, 'chars': len(text), 'truncated': truncated}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--url')
    ap.add_argument('--file')
    ap.add_argument('--name', default='')
    args = ap.parse_args()

    try:
        if args.url:
            data, ctype, hops = fetch(args.url)
            out = extract(data, ctype, args.url)
            out['source'] = hops[-1]
            if len(hops) > 1:
                out['note'] = 'followed %d redirect(s)' % (len(hops) - 1)
        elif args.file:
            with open(args.file, 'rb') as fh:
                data = fh.read(MAX_BYTES + 1)
            if len(data) > MAX_BYTES:
                raise Refused('that document is larger than the %d MB limit'
                              % (MAX_BYTES // (1024 * 1024)))
            out = extract(data, '', args.name or args.file)
            out['source'] = args.name or os.path.basename(args.file)
        else:
            raise Refused('give --url or --file')
        out['ok'] = True
        if not out['text'].strip():
            out['ok'] = False
            out['error'] = 'no text could be read from that document'
        json.dump(out, sys.stdout)
    except Refused as exc:
        json.dump({'ok': False, 'error': str(exc)}, sys.stdout)
    except Exception as exc:                                  # noqa: BLE001
        # The message can carry a hostname or a path; the wording stays generic.
        print('read_document failed: %r' % (exc,), file=sys.stderr)
        json.dump({'ok': False, 'error': 'that document could not be read'}, sys.stdout)


if __name__ == '__main__':
    main()
