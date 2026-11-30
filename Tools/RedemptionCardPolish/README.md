# RedemptionCardPolish

Applies the golden border overlay (`border/Golden_Border.png`) to Redemption TCG card images and outputs optimized RGB JPEGs into `cards_polished/` using incremental delta synchronization.

## Features

- **Dual Source Backends:**
  - `json` (default): Reads `cardData.json` from `landofredemption`, normalizes `imgFile` stems (with slug fallback), deduplicates shared printings, and fetches raw card images from Vercel Blob storage with retry/backoff and ETag/Last-Modified support.
  - `lackey`: Scans a local LackeyCCG `setimages` folder via `os.scandir`.
- **Reliable Delta Sync:**
  - Persists SHA-256 hashes, file metadata, frame hash, and render settings in `cache/polish_manifest.json`.
  - Automatically rebuilds outputs when `border/Golden_Border.png` or JPEG/border settings in `config.json` change while reusing cached raw images in `cache/raw_cards/`.
  - Optional `--prune` removes orphaned JPEGs no longer present in the active source.
- **Fast & Resilient Rendering:**
  - Thread-safe `FrameCache` loads and resizes the border PNG once per card dimension.
  - Multi-threaded processing, opaque background compositing, `subsampling=0` for sharp card text, and atomic `.tmp` writes.

## Setup

```powershell
python -m venv .venv
.venv\Scripts\Activate.ps1
pip install -r requirements.txt
```

## Configuration (`config.json`)

Default paths and rendering parameters are stored in `config.json`. Relative paths resolve against the `Tools/RedemptionCardPolish` directory. Override the source mode via CLI (`--source json|lackey`) or environment variable (`CARDPOLISH_SOURCE`).

## Usage

```powershell
# Default: fetch cardData.json + download missing/new cards from Vercel Blob
.venv\Scripts\python.exe main.py

# Use a local cardData.json file (e.g. from Tools/RedemptionCardData)
.venv\Scripts\python.exe main.py --carddata-file ..\RedemptionCardData\data\carddata_raw.json

# Verify already-cached remote blob images with conditional HTTP requests
.venv\Scripts\python.exe main.py --check-remote

# Local LackeyCCG directory mode
.venv\Scripts\python.exe main.py --source lackey

# Force rebuild and remove orphaned outputs
.venv\Scripts\python.exe main.py --force --prune
```

## Running Tests

```powershell
.venv\Scripts\python.exe -m unittest discover -s tests -v
```
