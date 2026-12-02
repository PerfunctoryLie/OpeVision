"""Initial download settings for OpeVision's private Edge profile."""
import json
from pathlib import Path
from tempfile import NamedTemporaryFile


def prepare_profile(data: Path) -> None:
    downloads = data.parent / "Exports"
    downloads.mkdir(exist_ok=True)
    default = data / "edge-e" / "Default"
    default.mkdir(parents=True, exist_ok=True)
    preferences = default / "Preferences"
    if preferences.exists():
        return  # Edge owns this file after first launch.
    folder = str(downloads.resolve())
    prefs = {
        "download": {"default_directory": folder, "prompt_for_download": False},
        "savefile": {"default_directory": folder},
    }
    with NamedTemporaryFile(mode="w", encoding="utf-8", dir=default, delete=False) as out:
        json.dump(prefs, out, ensure_ascii=False)
    Path(out.name).replace(preferences)
