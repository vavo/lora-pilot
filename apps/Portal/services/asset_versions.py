"""ControlPilot's index.html with a content hash on each local script and stylesheet URL.

The server adds `?v=<hash>` when it serves the page, so a changed file gets a new URL and nobody edits tokens by hand.
Each request hashes the files again (about 10 ms for the shipped page), so no token can go stale.
A URL that is not a file under the static folder stays as it is.
"""
import hashlib
import re
from pathlib import Path

from fastapi.responses import HTMLResponse

# src="/js/x.js" or href="/css/x.css", with or without an old ?v= token. "//host/x.js" is not local.
_ASSET = re.compile(r'(\s(?:src|href)=")(/(?!/)[^"?#]+\.(?:js|css))(?:\?v=[^"#]*)?(")')
_NO_STORE = {
    "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
    "Pragma": "no-cache",
    "Expires": "0",
    "CDN-Cache-Control": "no-store",
}


class AssetVersions:
    def __init__(self, root: Path):
        self.root = Path(root).resolve()

    def token(self, url: str) -> str:
        """The content hash of the file at url, or "" when it is not a file under the root."""
        try:
            path = (self.root / url.lstrip("/")).resolve()
            if not path.is_relative_to(self.root):
                return ""
            return hashlib.sha256(path.read_bytes()).hexdigest()[:12]
        except (OSError, RuntimeError, ValueError):  # Missing, a folder, a symlink loop or unreadable: no token.
            return ""

    def html(self, name: str = "index.html") -> str:
        def versioned(match):
            token = self.token(match.group(2))
            return f"{match.group(1)}{match.group(2)}{'?v=' + token if token else ''}{match.group(3)}"
        return _ASSET.sub(versioned, (self.root / name).read_text(encoding="utf-8"))

    def page(self) -> HTMLResponse:
        return HTMLResponse(self.html(), headers=_NO_STORE)

    def add_routes(self, app):
        """Serve the page at / and /index.html. A route that the app added before wins, as the review pages do."""
        for url in ("/", "/index.html"):
            app.add_api_route(url, self.page, methods=["GET", "HEAD"], include_in_schema=False)
