"""The Minutes web app: the page, its API, and the Relay app protocol (v2) over the same meetings folder.

There is no login: anyone who reaches the port can upload recordings and read transcripts, so serve it only on
loopback and a private network. Against other web pages the server
- answers only requests addressed to an IP address or localhost, which blocks DNS rebinding;
- takes uploads only from its own page: they must carry X-Minutes: 1, a header other sites cannot send without a
  CORS preflight this server never grants, and any Origin must be this server's own;
- takes /_relay/call only without an Origin header and as JSON, as Relay's service sends it;
- lets only the configured Relay origins frame the page."""

from __future__ import annotations

import json
import re
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from minutes.meetings import DOCUMENTS, MeetingError, Meetings

MAX_CALL_BYTES = 64 * 1024
_IP_HOST = re.compile(r"^(\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:.]+\]|localhost)(:\d+)?$", re.IGNORECASE)
_PAGE_DIR = Path(__file__).parent

MANIFEST = {
    "version": 2,
    "id": "minutes",
    "name": "Minutes",
    "description": "Meeting recordings transcribed on this computer, with their transcripts and summaries.",
    "instructions": (
        "Use meetings.list to see the meetings, newest first, with their status and which documents each has. "
        "Use meetings.read to read a meeting's transcript, speaker_transcript (who said what) or summary, then "
        "present its returned presentation to open it in the page. Transcripts come from speech recognition and "
        "can contain misheard words; summaries are written by hand. Meetings are uploaded in the page."
    ),
    "view": {"path": "/_relay/view"},
}
OPERATIONS = [
    {
        "name": "meetings.list",
        "description": "List meetings, newest first, with status (ready, queued, transcribing, failed, "
        "untranscribed) and the documents each has.",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "meetings.read",
        "description": "Read one document of a meeting.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "name": {"type": "string", "description": "Meeting name from meetings.list."},
                "document": {"type": "string", "enum": list(DOCUMENTS), "default": "transcript"},
            },
            "required": ["name"],
            "additionalProperties": False,
        },
    },
]


def serve(meetings: Meetings, port: int, relay_origins: list[str]) -> None:
    """Serve the app on 127.0.0.1:<port> until interrupted."""
    server = make_server(meetings, port, relay_origins)
    print(f"Minutes: http://127.0.0.1:{server.server_address[1]}", flush=True)
    server.serve_forever()


def make_server(meetings: Meetings, port: int, relay_origins: list[str]) -> ThreadingHTTPServer:
    """Bind the app to 127.0.0.1:<port> (0 picks a free port) without serving yet."""

    class Handler(_Handler):
        pass

    Handler.meetings = meetings
    Handler.relay_origins = relay_origins
    return ThreadingHTTPServer(("127.0.0.1", port), Handler)


class _Handler(BaseHTTPRequestHandler):
    meetings: Meetings
    relay_origins: list[str]
    timeout = 120  # A device that drops off mid-upload raises here instead of holding the thread forever.

    def do_GET(self) -> None:
        self._handle(self._get)

    def do_POST(self) -> None:
        self._handle(self._post)

    def log_request(self, code="-", size="-") -> None:
        pass  # The page polls; log only errors.

    def _handle(self, route) -> None:
        if not _IP_HOST.match(self.headers.get("Host", "")):
            return self._json(421, {"error": "Open Minutes by IP address or localhost."})
        url = urlsplit(self.path)
        query = {key: values[0] for key, values in parse_qs(url.query).items()}
        try:
            route(url.path, query)
        except MeetingError as exc:
            self._json(400, {"error": str(exc)})
        except Exception:  # noqa: BLE001 - answer 500 and keep serving
            traceback.print_exc()
            self._json(500, {"error": "Something went wrong in Minutes. See its log."})

    def _get(self, path: str, query: dict[str, str]) -> None:
        if path == "/":
            self._page("page.html", "text/html", "frame-ancestors 'none'")
        elif path == "/_relay/view":
            parent = query.get("parentOrigin")
            if parent not in self.relay_origins or not query.get("token"):
                return self._json(403, {"error": "This Relay parent is not configured."})
            self._page("page.html", "text/html", f"script-src 'self' {parent}; frame-ancestors {parent}")
        elif path == "/page.js":
            self._page("page.js", "text/javascript")
        elif path == "/api/meetings":
            self._json(200, {"meetings": self.meetings.list()})
        elif path == "/api/read":
            self._json(200, {"text": self.meetings.read(query.get("name", ""), query.get("document", ""))})
        elif path == "/_relay/manifest":
            self._json(200, MANIFEST)
        elif path == "/_relay/operations":
            self._json(200, {"operations": OPERATIONS})
        else:
            self._json(404, {"error": "Not found."})

    def _post(self, path: str, query: dict[str, str]) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        if length < 0:
            return self._json(400, {"error": "Bad Content-Length."})
        if path == "/api/meetings":
            origin = self.headers.get("Origin")
            if self.headers.get("X-Minutes") != "1" or (
                origin is not None and urlsplit(origin).netloc != self.headers["Host"]
            ):
                return self._json(403, {"error": "Uploads must come from the Minutes page."})
            name = self.meetings.add(query.get("filename", ""), self.rfile, length, query.get("language", "auto"))
            self._json(202, {"name": name})
        elif path == "/_relay/call":
            if "Origin" in self.headers:
                return self._json(403, {"error": "Relay calls come from the Relay service, not a web page."})
            if not self.headers.get("Content-Type", "").startswith("application/json"):
                return self._json(415, {"error": "Expected JSON."})
            if length > MAX_CALL_BYTES:
                return self._json(413, {"error": "Call too large."})
            try:
                call = json.loads(self.rfile.read(length))
            except ValueError:
                return self._json(400, {"error": "Expected JSON."})
            self._ndjson(self._call(call))
        else:
            self._json(404, {"error": "Not found."})

    def _call(self, call) -> dict:
        """Run one Relay operation and return its terminal NDJSON event."""
        operation = call.get("operation") if isinstance(call, dict) else None
        arguments = call.get("arguments", {}) if isinstance(call, dict) else None
        if not isinstance(arguments, dict):
            return {"type": "error", "message": "arguments must be an object."}
        try:
            if operation == "meetings.list":
                return {"type": "result", "result": {"data": {"meetings": self.meetings.list()}}}
            if operation == "meetings.read":
                name, document = arguments.get("name"), arguments.get("document", "transcript")
                if not isinstance(name, str) or not isinstance(document, str):
                    return {"type": "error", "message": "meetings.read needs a name and an optional document."}
                text = self.meetings.read(name, document)
                presentation = {"viewId": "meeting", "state": {"name": name, "document": document}}
                data = {"name": name, "document": document, "text": text, "presentation": presentation}
                return {"type": "result", "result": {"data": data}}
        except MeetingError as exc:
            return {"type": "error", "message": str(exc)}
        return {"type": "error", "message": "Use meetings.list or meetings.read."}

    def _page(self, file: str, content_type: str, framing: str | None = None) -> None:
        csp = "default-src 'self'; style-src 'self' 'unsafe-inline'" + (f"; {framing}" if framing else "")
        self._send(200, (_PAGE_DIR / file).read_bytes(), f"{content_type}; charset=utf-8", csp)

    def _json(self, status: int, body: dict) -> None:
        self._send(status, json.dumps(body, ensure_ascii=False).encode(), "application/json")

    def _ndjson(self, event: dict) -> None:
        self._send(200, (json.dumps(event, ensure_ascii=False) + "\n").encode(), "application/x-ndjson")

    def _send(self, status: int, body: bytes, content_type: str, csp: str | None = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        if csp:
            self.send_header("Content-Security-Policy", csp)
        self.end_headers()
        self.wfile.write(body)
