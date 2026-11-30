#!/usr/bin/env python3
"""
Turn exported photos into the encrypted data the map reads.

What it does, for every photo it is given:
  * reads where and when it was taken (EXIF GPS + DateTimeOriginal, or an XMP sidecar)
  * names the place offline (city / region / country, from GeoNames)
  * makes a square thumbnail and a display-size copy, both WebP
  * drops every other piece of metadata (camera, device, original file)
  * encrypts everything with AES-256-GCM, key derived from the passphrase

Nothing readable is written to data/: file names are random and every file,
including the list of photos, is ciphertext.

Usage
  PLACES_PASSPHRASE='...' python3 tools/build.py init
  PLACES_PASSPHRASE='...' python3 tools/build.py add ~/Desktop/export.zip
  python3 tools/build.py add photos/ --overrides tools/overrides.json
  python3 tools/build.py list
  python3 tools/build.py remove IMG_1234.HEIC
  python3 tools/build.py rename "San Bruno" "SFO"
  python3 tools/build.py title "Every place we've met"
  python3 tools/build.py rekey            # change the passphrase

The passphrase is read from $PLACES_PASSPHRASE, or asked for.

overrides.json (optional) fixes or fills in details, keyed by file name:
  {
    "IMG_1234.HEIC": {"lat": 31.2304, "lng": 121.4737, "place": "The Bund"},
    "IMG_2000.JPG":  {"date": "2021-05-03", "caption": "First dinner"},
    "IMG_2001.JPG":  {"skip": true}
  }
"""
from __future__ import annotations

import argparse
import base64
import datetime as dt
import getpass
import hashlib
import io
import json
import os
import re
import secrets
import shutil
import sys
import tempfile
import unicodedata
import zipfile
from pathlib import Path

from PIL import Image, ImageOps

try:
    import pillow_heif

    pillow_heif.register_heif_opener()
except ImportError:  # HEIC support is optional but strongly recommended
    pillow_heif = None

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"

IMAGE_EXT = {".jpg", ".jpeg", ".heic", ".heif", ".png", ".webp", ".tif", ".tiff"}
VIDEO_EXT = {".mov", ".mp4", ".m4v"}
SKIP_EXT = {".aae", ".xmp", ".json", ".ds_store"}
VIDEO_LONG_EDGE = 1920
VIDEO_PART = 16 * 1024 * 1024  # GitHub refuses files over 100 MB; the page uses the same size
ITERATIONS = 600_000
THUMB_PX = 256
FULL_PX = 2000
DEFAULT_TITLE = "Every place we\u2019ve met"

COUNTRY_NAMES = {
    "TW": "Taiwan", "HK": "Hong Kong", "MO": "Macau", "KR": "South Korea",
    "KP": "North Korea", "RU": "Russia", "IR": "Iran", "VN": "Vietnam",
    "LA": "Laos", "SY": "Syria", "TZ": "Tanzania", "BO": "Bolivia",
    "VE": "Venezuela", "MD": "Moldova", "US": "United States",
    "GB": "United Kingdom", "CZ": "Czechia", "TR": "Türkiye",
    "BN": "Brunei", "PS": "Palestine", "FM": "Micronesia",
}


# ---------------------------------------------------------------- crypto ---

def normalise(passphrase: str) -> bytes:
    return unicodedata.normalize("NFC", passphrase.strip()).encode("utf-8")


def derive_key(passphrase: str, salt: bytes, iterations: int) -> bytes:
    kdf = PBKDF2HMAC(algorithm=hashes.SHA256(), length=32, salt=salt, iterations=iterations)
    return kdf.derive(normalise(passphrase))


def seal(key: bytes, plaintext: bytes) -> bytes:
    iv = secrets.token_bytes(12)
    return iv + AESGCM(key).encrypt(iv, plaintext, None)


def unseal(key: bytes, blob: bytes) -> bytes:
    return AESGCM(key).decrypt(blob[:12], blob[12:], None)


def ask_passphrase(confirm: bool, prompt: str = "Passphrase: ") -> str:
    env = os.environ.get("PLACES_PASSPHRASE") or os.environ.get("NANCY_PASSPHRASE")
    if env:
        return env
    first = getpass.getpass(prompt)
    if confirm and getpass.getpass("Again: ") != first:
        sys.exit("The two passphrases differ.")
    if not first.strip():
        sys.exit("The passphrase can't be empty.")
    return first


class Vault:
    """data/lock.json + data/manifest.bin + data/p/<id>.t|.f"""

    def __init__(self, data: Path, passphrase: str | None = None, create: bool = False):
        self.data = data
        self.photos_dir = data / "p"
        lock_path = data / "lock.json"
        if lock_path.exists():
            lock = json.loads(lock_path.read_text())
            self.salt = base64.b64decode(lock["salt"])
            self.iterations = int(lock["iter"])
            passphrase = passphrase or ask_passphrase(confirm=False)
            self.key = derive_key(passphrase, self.salt, self.iterations)
            try:
                self.manifest = json.loads(unseal(self.key, (data / "manifest.bin").read_bytes()))
            except Exception:
                sys.exit("That passphrase doesn't open the existing photos in data/.")
        elif create:
            passphrase = passphrase or ask_passphrase(confirm=True, prompt="Choose a passphrase: ")
            self.salt = secrets.token_bytes(16)
            self.iterations = ITERATIONS
            self.key = derive_key(passphrase, self.salt, self.iterations)
            self.manifest = {"v": 1, "title": DEFAULT_TITLE, "photos": []}
        else:
            sys.exit(f"No photos yet in {data}. Run `add` first.")

    def save(self) -> None:
        self.data.mkdir(parents=True, exist_ok=True)
        self.photos_dir.mkdir(exist_ok=True)
        self.manifest["photos"].sort(key=lambda p: (p["t"] or "", p["id"]))
        self.manifest["updated"] = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        (self.data / "manifest.bin").write_bytes(seal(self.key, json.dumps(self.manifest, ensure_ascii=False).encode()))
        (self.data / "lock.json").write_text(json.dumps({
            "v": 1, "kdf": "PBKDF2-SHA256", "iter": self.iterations,
            "salt": base64.b64encode(self.salt).decode(),
        }) + "\n")

    def put(self, name: str, payload: bytes) -> None:
        self.photos_dir.mkdir(parents=True, exist_ok=True)
        (self.photos_dir / name).write_bytes(seal(self.key, payload))

    def get(self, name: str) -> bytes:
        return unseal(self.key, (self.photos_dir / name).read_bytes())


# -------------------------------------------------------------- metadata ---

def _ratio(v) -> float:
    try:
        return float(v)
    except TypeError:
        num, den = v
        return num / den if den else 0.0


def _dms(values) -> float:
    d, m, s = (_ratio(x) for x in values)
    return d + m / 60 + s / 3600


def gps_from_exif(exif) -> tuple[float, float] | None:
    try:
        gps = exif.get_ifd(0x8825)
    except Exception:
        return None
    if not gps or 2 not in gps or 4 not in gps:
        return None
    try:
        lat, lng = _dms(gps[2]), _dms(gps[4])
    except Exception:
        return None
    ref = lambda k: (gps.get(k) or "").decode() if isinstance(gps.get(k), bytes) else (gps.get(k) or "")
    if ref(1).upper().startswith("S"):
        lat = -lat
    if ref(3).upper().startswith("W"):
        lng = -lng
    if abs(lat) < 1e-6 and abs(lng) < 1e-6:
        return None
    if not (-90 <= lat <= 90 and -180 <= lng <= 180):
        return None
    return lat, lng


def date_from_exif(exif) -> str | None:
    try:
        sub = exif.get_ifd(0x8769)
    except Exception:
        sub = {}
    raw = sub.get(0x9003) or sub.get(0x9004) or exif.get(0x0132)
    if isinstance(raw, bytes):
        raw = raw.decode(errors="ignore")
    if not raw:
        return None
    m = re.match(r"(\d{4})[:\-](\d{2})[:\-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})", raw.strip())
    if not m or m.group(1) == "0000":
        return None
    return "{}-{}-{}T{}:{}:{}".format(*m.groups())


_XMP_COORD = re.compile(r"^\s*(\d+(?:\.\d+)?)(?:,(\d+(?:\.\d+)?))?(?:,(\d+(?:\.\d+)?))?\s*([NSEW])?\s*$")


def _xmp_coord(text: str) -> float | None:
    m = _XMP_COORD.match(text)
    if not m:
        try:
            return float(text)
        except ValueError:
            return None
    d, mnt, sec, hemi = m.groups()
    v = float(d) + (float(mnt) / 60 if mnt else 0) + (float(sec) / 3600 if sec else 0)
    return -v if hemi in ("S", "W") else v


def _xmp_field(xmp: str, name: str) -> str | None:
    m = re.search(rf'{name}\s*=\s*"([^"]+)"', xmp) or re.search(rf"<{name}>([^<]+)</{name}>", xmp)
    return m.group(1) if m else None


def meta_from_xmp(xmp: str) -> tuple[tuple[float, float] | None, str | None]:
    lat_s, lng_s = _xmp_field(xmp, "exif:GPSLatitude"), _xmp_field(xmp, "exif:GPSLongitude")
    gps = None
    if lat_s and lng_s:
        lat, lng = _xmp_coord(lat_s), _xmp_coord(lng_s)
        if lat is not None and lng is not None and not (lat == 0 and lng == 0):
            gps = (lat, lng)
    when = _xmp_field(xmp, "exif:DateTimeOriginal") or _xmp_field(xmp, "photoshop:DateCreated") or _xmp_field(xmp, "xmp:CreateDate")
    if when:
        m = re.match(r"(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?", when)
        when = None
        if m:
            y, mo, d, h, mi, s = m.groups()
            when = f"{y}-{mo}-{d}T{h or '12'}:{mi or '00'}:{s or '00'}"
    return gps, when


# ---------------------------------------------------------------- places ---

_cities = None
_REGION_SUFFIX = re.compile(r"\s+(Shi|Sheng|(?:\w+\s)?Zizhiqu|Tebie Xingzhengqu)$")


def _load_cities():
    """Cities over 15k people, as arrays, for a population-weighted lookup."""
    global _cities
    if _cities is None:
        import geonamescache
        import numpy as np

        rows = list(geonamescache.GeonamesCache(min_city_population=15000).get_cities().values())
        _cities = {
            "name": [r["name"] for r in rows],
            "cc": np.array([r["countrycode"] for r in rows]),
            "lat": np.radians(np.array([r["latitude"] for r in rows], float)),
            "lng": np.radians(np.array([r["longitude"] for r in rows], float)),
            "pop": np.array([r["population"] for r in rows], float),
        }
    return _cities


def _best_city(lat: float, lng: float, cc: str) -> str | None:
    """The city a person would say they were in: big and near wins over tiny and nearest."""
    import numpy as np

    c = _load_cities()
    la, ln = np.radians(lat), np.radians(lng)
    a = np.sin((c["lat"] - la) / 2) ** 2 + np.cos(la) * np.cos(c["lat"]) * np.sin((c["lng"] - ln) / 2) ** 2
    km = 6371 * 2 * np.arcsin(np.sqrt(a))
    ok = (km < 35) & (c["cc"] == cc)
    if not ok.any():
        return None
    score = np.where(ok, c["pop"] / (km + 2) ** 2, -1)
    return c["name"][int(score.argmax())]


def place_names(coords: list[tuple[float, float]]) -> list[dict]:
    """Offline: GeoNames data shipped with reverse_geocoder and geonamescache."""
    if not coords:
        return []
    import contextlib

    import reverse_geocoder

    with contextlib.redirect_stdout(io.StringIO()):
        hits = reverse_geocoder.search(coords)
    out = []
    for (lat, lng), h in zip(coords, hits):
        cc = h.get("cc", "")
        country = country_name(cc)
        place = _best_city(lat, lng, cc) or h.get("name", "")
        region = _REGION_SUFFIX.sub("", h.get("admin1", "") or "")
        if region in (place, country):
            region = ""
        if place == country:
            region = ""
        out.append({"place": place, "region": region, "country": country})
    return out


def country_name(cc: str) -> str:
    if cc in COUNTRY_NAMES:
        return COUNTRY_NAMES[cc]
    try:
        import pycountry

        c = pycountry.countries.get(alpha_2=cc)
        return getattr(c, "common_name", None) or c.name
    except Exception:
        return cc


# ---------------------------------------------------------------- images ---

def iter_sources(paths: list[str], scratch: Path):
    for raw in paths:
        p = Path(raw).expanduser()
        if p.is_file() and p.suffix.lower() == ".zip":
            dest = scratch / f"zip-{secrets.token_hex(4)}"
            with zipfile.ZipFile(p) as z:
                for info in z.infolist():
                    name = Path(info.filename)
                    if info.is_dir() or name.name.startswith("._") or "__MACOSX" in name.parts:
                        continue
                    target = dest / name.name
                    n = 1
                    while target.exists():
                        target = dest / f"{name.stem}-{n}{name.suffix}"
                        n += 1
                    target.parent.mkdir(parents=True, exist_ok=True)
                    with z.open(info) as src, open(target, "wb") as out:
                        shutil.copyfileobj(src, out)
            yield from sorted(f for f in dest.rglob("*") if f.is_file())
        elif p.is_dir():  # skips hidden folders such as .git
            yield from sorted(f for f in p.rglob("*") if f.is_file() and not any(part.startswith(".") for part in f.relative_to(p).parts))
        elif p.is_file():
            yield p
        else:
            print(f"  ! not found: {p}")


def sidecar_xmp(path: Path) -> str | None:
    for cand in (path.with_suffix(".xmp"), path.with_suffix(".XMP"), Path(str(path) + ".xmp")):
        if cand.exists():
            return cand.read_text(errors="ignore")
    return None


def webp(img: Image.Image, quality: int) -> bytes:
    buf = io.BytesIO()
    img.save(buf, "WEBP", quality=quality, method=6)
    return buf.getvalue()


def render(img: Image.Image) -> tuple[bytes, bytes, int, int]:
    img = ImageOps.exif_transpose(img)
    if img.mode not in ("RGB", "RGBA"):
        img = img.convert("RGB")
    if img.mode == "RGBA":
        bg = Image.new("RGB", img.size, (255, 255, 255))
        bg.paste(img, mask=img.split()[3])
        img = bg
    full = img.copy()
    full.thumbnail((FULL_PX, FULL_PX), Image.Resampling.LANCZOS)
    thumb = ImageOps.fit(img, (THUMB_PX, THUMB_PX), Image.Resampling.LANCZOS, centering=(0.5, 0.45))
    return webp(thumb, 74), webp(full, 80), full.width, full.height


# ---------------------------------------------------------------- videos ---
# Same result as adding a video on the map page: 1080p H.264 (at most 30 fps), AAC sound,
# no metadata, saved as encrypted 16 MB parts <id>.v0, .v1, ... Needs ffmpeg and ffprobe.

import subprocess


def have_ffmpeg() -> bool:
    return bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))


def probe(path: Path) -> dict:
    out = subprocess.run(["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", str(path)],
                         capture_output=True, text=True, check=True).stdout
    return json.loads(out)


def iso6709(text: str) -> tuple[float, float] | None:
    m = re.match(r"\s*([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)", text)
    if not m:
        return None
    lat, lng = float(m.group(1)), float(m.group(2))
    if abs(lat) > 90 or abs(lng) > 180 or (lat == 0 and lng == 0):
        return None
    return lat, lng


def video_meta(info: dict) -> tuple[tuple[float, float] | None, str | None]:
    """iPhones keep a video's place and time in QuickTime tags, not EXIF."""
    tags = {k.lower(): v for k, v in (info.get("format", {}).get("tags") or {}).items()}
    gps = when = None
    for k, v in tags.items():
        if gps is None and ("iso6709" in k or k.endswith("location")):
            gps = iso6709(v)
        if when is None and "creationdate" in k:
            m = re.match(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}", v)
            when = m.group(0) if m else None
    if when is None and tags.get("creation_time"):
        m = re.match(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}", tags["creation_time"])
        when = m.group(0) if m and not m.group(0).startswith("1970") else None  # UTC: close enough
    return gps, when


def quick_hash(path: Path) -> str:
    """Same fingerprint the map page uses for videos: first and last 4 MB plus the size."""
    n = 4 * 1024 * 1024
    size = path.stat().st_size
    with open(path, "rb") as f:
        head = f.read(n)
        f.seek(max(0, size - n))
        tail = f.read(n)
    return hashlib.sha256(head + tail + str(size).encode()).hexdigest()[:20]


def shrink_video(src: Path, dst: Path, info: dict) -> None:
    video = next(s for s in info["streams"] if s.get("codec_type") == "video")
    chain = ["scale='if(gte(iw,ih),min(%d,iw),-2)':'if(gte(iw,ih),-2,min(%d,ih))':flags=lanczos" % (VIDEO_LONG_EDGE, VIDEO_LONG_EDGE)]
    if video.get("color_transfer") in ("arib-std-b67", "smpte2084"):  # iPhone HDR: map to normal range
        chain.append("zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,"
                     "zscale=t=bt709:m=bt709:r=tv")
    chain.append("format=yuv420p")
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(src),
           "-map", "0:v:0", "-map", "0:a:0?", "-vf", ",".join(chain),
           "-c:v", "libx264", "-preset", "fast", "-profile:v", "high", "-crf", "23", "-maxrate", "4500k", "-bufsize", "9000k",
           "-fpsmax", "30", "-c:a", "aac", "-b:a", "128k", "-ac", "2",
           "-map_metadata", "-1", "-map_chapters", "-1", "-movflags", "+faststart", str(dst)]
    subprocess.run(cmd, check=True)


def poster_frame(path: Path, duration: float) -> Image.Image:
    at = f"{min(0.5, duration / 3):.2f}"
    png = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-ss", at, "-i", str(path), "-frames:v", "1",
                          "-f", "image2pipe", "-c:v", "png", "-"], capture_output=True, check=True).stdout
    img = Image.open(io.BytesIO(png))
    img.load()
    return img


def add_video(vault: "Vault", path: Path, scratch: Path, fallback_gps=None) -> dict | str:
    """Returns the new entry, or a reason it was skipped."""
    info = probe(path)
    if not any(s.get("codec_type") == "video" for s in info.get("streams", [])):
        return "unreadable"
    gps, when = video_meta(info)
    gps = gps or fallback_gps
    if gps is None:
        return "nolocation"
    out = scratch / f"{secrets.token_hex(6)}.mp4"
    shrink_video(path, out, info)
    shrunk = probe(out)
    stream = next(s for s in shrunk["streams"] if s.get("codec_type") == "video")
    duration = float(shrunk["format"].get("duration") or 0)
    entry = {"id": secrets.token_hex(8), "name": path.name, "src": quick_hash(path), "t": when,
             "lat": round(gps[0], 6), "lng": round(gps[1], 6)}
    data = out.read_bytes()
    parts = [data[i:i + VIDEO_PART] for i in range(0, len(data), VIDEO_PART)]
    for i, part in enumerate(parts):
        vault.put(f"{entry['id']}.v{i}", part)
    thumb, full, w, h = render(poster_frame(out, duration))
    vault.put(f"{entry['id']}.t", thumb)
    vault.put(f"{entry['id']}.f", full)
    entry.update({"w": int(stream["width"]), "h": int(stream["height"]), "kind": "video",
                  "dur": round(duration, 1), "parts": len(parts), "size": len(data)})
    out.unlink(missing_ok=True)
    return entry


# -------------------------------------------------------------- commands ---

def load_overrides(path: str | None) -> dict:
    if not path:
        return {}
    data = json.loads(Path(path).read_text())
    return {k.lower(): v for k, v in data.items()}


def override_for(overrides: dict, name: str) -> dict:
    return overrides.get(name.lower()) or overrides.get(Path(name).stem.lower()) or {}


def apply_override(entry: dict, ov: dict) -> None:
    if "lat" in ov and "lng" in ov:
        entry["lat"], entry["lng"] = round(float(ov["lat"]), 6), round(float(ov["lng"]), 6)
    if "date" in ov:
        d = str(ov["date"])
        entry["t"] = d if "T" in d else f"{d}T12:00:00"
    for k in ("place", "region", "country", "caption"):
        if k in ov:
            entry[k] = ov[k]


def cmd_add(args) -> None:
    vault = Vault(Path(args.data), create=True)
    overrides = load_overrides(args.overrides)
    photos = vault.manifest["photos"]
    known_hash = {p.get("src") for p in photos}
    # the same photo exported twice keeps its file name and capture time;
    # two shots taken in the same second have different names, so both stay
    known_moment = {(p.get("name", "").lower(), p["t"]) for p in photos if p.get("t")}

    added, no_location, duplicates, skipped, failed = [], [], [], [], []
    pending = []  # entries needing a place name

    with tempfile.TemporaryDirectory() as scratch:
        for path in iter_sources(args.sources, Path(scratch)):
            ext = path.suffix.lower()
            if ext in SKIP_EXT or path.name.lower() == ".ds_store":
                continue
            if ext in VIDEO_EXT:
                if not have_ffmpeg():
                    skipped.append(f"{path.name} (video: needs ffmpeg, or add it on the map page)")
                    continue
                ov = override_for(overrides, path.name)
                if ov.get("skip"):
                    skipped.append(f"{path.name} (skipped by overrides)")
                    continue
                digest = quick_hash(path)
                if digest in known_hash:
                    duplicates.append(path.name)
                    continue
                print(f"  shrinking {path.name} ({path.stat().st_size / 1e6:.0f} MB) ...", flush=True)
                fallback = (float(ov["lat"]), float(ov["lng"])) if "lat" in ov and "lng" in ov else None
                try:
                    entry = add_video(vault, path, Path(scratch), fallback)
                except Exception as e:  # noqa: BLE001
                    failed.append(f"{path.name} ({e.__class__.__name__})")
                    continue
                if entry == "nolocation":
                    no_location.append(path.name)
                    continue
                if entry == "unreadable":
                    failed.append(f"{path.name} (no video in it)")
                    continue
                apply_override(entry, ov)
                moment = (path.name.lower(), entry["t"])
                if entry["t"] and moment in known_moment:
                    for f in vault.photos_dir.glob(f"{entry['id']}.*"):
                        f.unlink()
                    duplicates.append(path.name)
                    continue
                known_hash.add(entry["src"])
                if entry["t"]:
                    known_moment.add(moment)
                photos.append(entry)
                added.append(entry)
                continue
            if ext not in IMAGE_EXT:
                skipped.append(f"{path.name} (not a photo)")
                continue
            if ext in {".heic", ".heif"} and pillow_heif is None:
                failed.append(f"{path.name} (install pillow-heif to read HEIC)")
                continue
            ov = override_for(overrides, path.name)
            if ov.get("skip"):
                skipped.append(f"{path.name} (skipped by overrides)")
                continue

            raw = path.read_bytes()
            digest = hashlib.sha256(raw).hexdigest()[:20]
            if digest in known_hash:
                duplicates.append(path.name)
                continue
            try:
                img = Image.open(io.BytesIO(raw))
                img.load()
            except Exception as e:  # noqa: BLE001
                failed.append(f"{path.name} ({e.__class__.__name__})")
                continue

            exif = img.getexif()
            gps, when = gps_from_exif(exif), date_from_exif(exif)
            xmp = sidecar_xmp(path) or (img.info.get("xmp").decode(errors="ignore") if isinstance(img.info.get("xmp"), bytes) else img.info.get("xmp"))
            if xmp and (gps is None or when is None):
                xgps, xwhen = meta_from_xmp(xmp)
                gps, when = gps or xgps, when or xwhen

            entry = {"id": secrets.token_hex(8), "name": path.name, "src": digest, "t": when}
            if gps:
                entry["lat"], entry["lng"] = round(gps[0], 6), round(gps[1], 6)
            apply_override(entry, ov)
            if "lat" not in entry:
                no_location.append(path.name)
                continue
            moment = (Path(path.name).name.lower(), entry["t"])
            if entry["t"] and moment in known_moment:
                duplicates.append(path.name)
                continue

            thumb, full, w, h = render(img)
            entry["w"], entry["h"] = w, h
            vault.put(f"{entry['id']}.t", thumb)
            vault.put(f"{entry['id']}.f", full)
            known_hash.add(digest)
            if entry["t"]:
                known_moment.add(moment)
            photos.append(entry)
            added.append(entry)

    # name every new photo's place; values set by overrides win
    aliases = vault.manifest.get("aliases", {})
    for entry, names in zip(added, place_names([(e["lat"], e["lng"]) for e in added])):
        names["place"] = aliases.get(names["place"], names["place"])
        if names.get("region") == names.get("place"):
            names["region"] = ""
        for k, v in names.items():
            entry.setdefault(k, v)

    # overrides can also correct photos added in an earlier run
    if overrides:
        for p in photos:
            ov = override_for(overrides, p.get("name", ""))
            if ov and p not in added:
                apply_override(p, ov)

    if args.title:
        vault.manifest["title"] = args.title
    vault.save()

    print(f"\nAdded {len(added)} photo{'s' if len(added) != 1 else ''}; {len(photos)} in total.")
    if no_location:
        print(f"\nNo location found in {len(no_location)} (add them to overrides.json to place them):")
        for n in no_location:
            print(f"  - {n}")
    if duplicates:
        print(f"\nAlready on the map, skipped {len(duplicates)}: " + ", ".join(duplicates[:12]) + (" ..." if len(duplicates) > 12 else ""))
    if skipped:
        print(f"\nIgnored {len(skipped)}: " + ", ".join(skipped[:12]) + (" ..." if len(skipped) > 12 else ""))
    if failed:
        print(f"\nCouldn't read {len(failed)}:")
        for n in failed:
            print(f"  - {n}")
    undated = [e["name"] for e in added if not e.get("t")]
    if undated:
        print(f"\nNo date found in {len(undated)}: " + ", ".join(undated[:12]))


def cmd_init(args) -> None:
    """Start an empty map, ready for photos added here or from the page."""
    data = Path(args.data)
    if (data / "lock.json").exists() and not args.force:
        sys.exit(f"{data} already holds a map. Use --force to replace it (its photos will be gone).")
    if args.force and data.exists():
        shutil.rmtree(data)
    vault = Vault(data, create=True)
    if args.title:
        vault.manifest["title"] = args.title
    for pair in args.alias or []:
        old, _, new = pair.partition("=")
        vault.manifest.setdefault("aliases", {})[old] = new
    vault.save()
    print(f"Empty map ready in {data}.")


def cmd_list(args) -> None:
    vault = Vault(Path(args.data))
    m = vault.manifest
    print(f"{m.get('title')!r}: {len(m['photos'])} photos\n")
    for p in m["photos"]:
        where = ", ".join(x for x in (p.get("place"), p.get("region"), p.get("country")) if x)
        kind = f"  [video {int(p.get('dur', 0)) // 60}:{int(p.get('dur', 0)) % 60:02d}]" if p.get("kind") == "video" else ""
        print(f"{(p.get('t') or '????-??-??')[:10]}  {p['name']:<28} {where}  ({p['lat']:.4f}, {p['lng']:.4f}){kind}")


def cmd_remove(args) -> None:
    vault = Vault(Path(args.data))
    targets = {t.lower() for t in args.names}
    keep, gone = [], []
    for p in vault.manifest["photos"]:
        (gone if p["id"] in targets or p.get("name", "").lower() in targets else keep).append(p)
    for p in gone:
        for f in vault.photos_dir.glob(f"{p['id']}.*"):  # .t, .f, and a video's .v0, .v1 ...
            f.unlink()
    vault.manifest["photos"] = keep
    vault.save()
    print(f"Removed {len(gone)}; {len(keep)} left.")


def cmd_rename(args) -> None:
    vault = Vault(Path(args.data))
    vault.manifest.setdefault("aliases", {})[args.old] = args.new
    n = 0
    for p in vault.manifest["photos"]:
        if p.get("place") == args.old:
            p["place"] = args.new
            n += 1
    vault.save()
    print(f"Renamed {args.old!r} to {args.new!r} on {n} photo{'s' if n != 1 else ''}; new photos there will use it too.")


def cmd_title(args) -> None:
    vault = Vault(Path(args.data))
    vault.manifest["title"] = args.title
    vault.save()
    print(f"Title set to {args.title!r}.")


def cmd_rekey(args) -> None:
    old = Vault(Path(args.data))
    new_pass = os.environ.get("PLACES_NEW_PASSPHRASE") or os.environ.get("NANCY_NEW_PASSPHRASE") or ask_passphrase(confirm=True, prompt="New passphrase: ")
    salt = secrets.token_bytes(16)
    new_key = derive_key(new_pass, salt, ITERATIONS)
    for f in sorted(old.photos_dir.iterdir()):
        f.write_bytes(seal(new_key, unseal(old.key, f.read_bytes())))
    upload = old.data / "upload.bin"  # the GitHub key the page uses to save photos
    if upload.exists():
        upload.write_bytes(seal(new_key, unseal(old.key, upload.read_bytes())))
    old.key, old.salt, old.iterations = new_key, salt, ITERATIONS
    old.save()
    print("Passphrase changed. Anyone who ticked 'Remember on this device' will be asked again.")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data", default=str(DATA), help="output folder (default: data/)")
    sub = ap.add_subparsers(dest="cmd", required=True)

    a = sub.add_parser("add", help="add photos (files, folders or .zip)")
    a.add_argument("sources", nargs="+")
    a.add_argument("--overrides", help="JSON file with per-photo fixes")
    a.add_argument("--title")
    a.set_defaults(func=cmd_add)

    i = sub.add_parser("init", help="start an empty map with a passphrase")
    i.add_argument("--title")
    i.add_argument("--alias", action="append", help='rename a place for every photo, e.g. "San Bruno=SFO"')
    i.add_argument("--force", action="store_true", help="replace an existing map")
    i.set_defaults(func=cmd_init)

    sub.add_parser("list", help="list what's on the map").set_defaults(func=cmd_list)

    r = sub.add_parser("remove", help="remove photos by file name or id")
    r.add_argument("names", nargs="+")
    r.set_defaults(func=cmd_remove)

    n = sub.add_parser("rename", help="rename a place, now and for future photos")
    n.add_argument("old")
    n.add_argument("new")
    n.set_defaults(func=cmd_rename)

    t = sub.add_parser("title", help="change the title shown on the map")
    t.add_argument("title")
    t.set_defaults(func=cmd_title)

    sub.add_parser("rekey", help="change the passphrase").set_defaults(func=cmd_rekey)

    args = ap.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
