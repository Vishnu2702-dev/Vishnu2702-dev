import base64
import html
import json
import os
import urllib.parse
import urllib.request

CLIENT_ID = os.environ["SPOTIFY_CLIENT_ID"]
CLIENT_SECRET = os.environ["SPOTIFY_CLIENT_SECRET"]
REFRESH_TOKEN = os.environ["SPOTIFY_REFRESH_TOKEN"]


def get_access_token() -> str:
    data = urllib.parse.urlencode(
        {
            "grant_type": "refresh_token",
            "refresh_token": REFRESH_TOKEN,
        }
    ).encode()
    auth = base64.b64encode(f"{CLIENT_ID}:{CLIENT_SECRET}".encode()).decode()
    req = urllib.request.Request(
        "https://accounts.spotify.com/api/token",
        data=data,
        headers={
            "Authorization": f"Basic {auth}",
            "Content-Type": "application/x-www-form-urlencoded",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode())["access_token"]


def fetch_track(token: str) -> tuple[str, str, str, bool]:
    headers = {"Authorization": f"Bearer {token}"}

    # 1. Try currently playing
    req = urllib.request.Request(
        "https://api.spotify.com/v1/me/player/currently-playing", headers=headers
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        if resp.status == 200:
            payload = json.loads(resp.read().decode())
            item = payload.get("item") or {}
            if item:
                title = item.get("name", "Unknown Track")
                artists = ", ".join(a["name"] for a in item.get("artists", []))
                url = item.get("external_urls", {}).get("spotify", "")
                is_playing = bool(payload.get("is_playing"))
                return title, artists, url, is_playing

    # 2. Fallback to recently played
    req = urllib.request.Request(
        "https://api.spotify.com/v1/me/player/recently-played?limit=1", headers=headers
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        payload = json.loads(resp.read().decode())
        items = payload.get("items") or []
        if items:
            track = items[0].get("track") or {}
            title = track.get("name", "Nothing playing")
            artists = ", ".join(a["name"] for a in track.get("artists", []))
            url = track.get("external_urls", {}).get("spotify", "")
            return title, artists, url, False

    return "Nothing playing right now", "Spotify", "", False


def write_svg(title: str, artists: str, url: str, is_playing: bool) -> None:
    status = "NOW PLAYING" if is_playing else "LAST PLAYED"
    safe_title = html.escape(title)
    safe_artists = html.escape(artists)
    safe_url = html.escape(url or "https://open.spotify.com")

    svg = f"""<svg xmlns="http://www.w3.org/2000/svg" width="600" height="100" viewBox="0 0 600 100" role="img" aria-label="Spotify {status}">
  <rect width="600" height="100" rx="12" fill="#121212" stroke="#1DB954" stroke-width="1.5"/>
  <circle cx="42" cy="50" r="18" fill="#1DB954"/>
  <text x="42" y="56" text-anchor="middle" font-family="Arial, sans-serif" font-size="18" font-weight="700" fill="#121212">♪</text>
  <a href="{safe_url}" target="_blank">
    <text x="78" y="34" font-family="Arial, sans-serif" font-size="11" font-weight="700" letter-spacing="1.2" fill="#1DB954">{status}</text>
    <text x="78" y="58" font-family="Arial, sans-serif" font-size="18" font-weight="700" fill="#FFFFFF">{safe_title}</text>
    <text x="78" y="80" font-family="Arial, sans-serif" font-size="13" fill="#B3B3B3">{safe_artists}</text>
  </a>
</svg>
"""
    with open("spotify.svg", "w", encoding="utf-8") as f:
        f.write(svg)


if __name__ == "__main__":
    token = get_access_token()
    title, artists, url, is_playing = fetch_track(token)
    write_svg(title, artists, url, is_playing)
