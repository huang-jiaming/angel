# Every place we've met

A private map of the places we've been together. Photos sit on the map as little prints and gather into stacks as you zoom out.

The site is public on GitHub Pages, but everything in `data/` is encrypted. It shows only a lock screen until you enter the passphrase. Then the photos, places and dates are decrypted in your browser and never sent anywhere.

## Adding photos on the site

Unlock the map and press **Add photos**. Everything happens in your browser: it reads where and when each photo was taken, names the place, makes a thumbnail and a display copy without the rest of the metadata, and encrypts them. It then saves the encrypted files to this repo, and everyone sees them a minute or two later, once GitHub Pages updates.

The first time, the page asks for a GitHub key that can write to this repo. This is a [fine-grained personal access token](https://github.com/settings/personal-access-tokens/new) limited to this repository, with **Contents: Read and write**. The page stores it in `data/upload.bin`, encrypted with the passphrase, so anyone who can unlock the map can add photos. When the token expires, the page asks for a new one.

Videos work the same way. The browser shrinks each one to 1080p H.264 (about 34 MB a minute) before saving it, in encrypted pieces of up to 16 MB, so there's no length limit per video. GitHub Pages sites can be at most 1 GB, which leaves room for roughly half an hour of video in total alongside the photos. Shrinking needs a browser that can encode video (Safari or Chrome, recent versions), and iPhone HEVC video needs a device that can decode it (iPhones and Macs can).

On iPhone, tap **Options** at the top of the photo picker and turn on **Location**, or photos and videos arrive with no place and are skipped.

## Adding photos with the script

Pull first (`git pull`), since the site commits to this repo too.

Export the photos from Apple Photos with their location kept:

- **On a Mac:** File → Export → Export N Photos, and tick **Location Information**.
- **On an iPhone:** Share → **Options**, and switch **Location** on.

Then either send the zip to Claude to add, or run the script yourself:

```sh
pip install -r tools/requirements.txt
PLACES_PASSPHRASE='…' python3 tools/build.py add ~/Desktop/export.zip
git add data && git commit -m "Add photos" && git push
```

The script reads each photo's location and date and names the place offline. It makes a thumbnail and a display copy, removes all other metadata, and encrypts the result. Original photos never go into the repo.

Photos with no location are listed at the end. To place them, add them to a `tools/overrides.json`:

```json
{
  "IMG_1234.HEIC": { "lat": 31.2304, "lng": 121.4737, "place": "The Bund" },
  "IMG_2000.JPG":  { "date": "2021-05-03", "caption": "First dinner" },
  "IMG_2001.JPG":  { "skip": true }
}
```

Then run `add` again with `--overrides tools/overrides.json`.

Other commands:

```sh
python3 tools/build.py init --title "Every place we've met"   # a new, empty map
python3 tools/build.py list
python3 tools/build.py remove IMG_1234.HEIC
python3 tools/build.py rename "San Bruno" "SFO"   # also applies to future photos
python3 tools/build.py title "Every place we've met"
python3 tools/build.py rekey        # change the passphrase
```

## Notes

- There is no way to recover a forgotten passphrase. Keep your original photos so the map can be rebuilt.
- "Remember on this device" saves the key in that browser. The lock button in the top right makes the browser forget it.
- Map: [MapLibre GL JS](https://maplibre.org), with tiles from [OpenFreeMap](https://openfreemap.org) and data from © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors. Place names: [GeoNames](https://www.geonames.org). Type: Newsreader and Hanken Grotesk (SIL OFL).
