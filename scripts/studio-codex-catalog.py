#!/usr/bin/env python3
"""Write the model-specific Studio speed choices from the official CLI catalog.

Usage: studio-codex-catalog.py 0.177.3 /absolute/path/models.json
Run again when upgrading the Studio's Codex CLI. Existing output is replaced
only after all required model entries have been found and validated.
"""
import copy
import json
import pathlib
import re
import sys
import urllib.request

# GPT-6.2 was released before the matching native Codex catalog landed. Keep
# the catalog usable by cloning the same-family native metadata for these IDs;
# an exact upstream entry automatically wins once a later CLI publishes one.
CATALOG_FALLBACK_SOURCES = {
    "gpt-6.2-sol": "gpt-6.1-sol",
    "gpt-6.2-astra": "gpt-6-astra",
}

def build_catalog(catalog, config):
    # The central Studio config owns membership and speeds. Clone full native
    # metadata so aliases retain tools, instructions, context, and effort support.
    models = re.findall(r'id: "cx/([^"]+)", provider: "codex", name: "([^"]+)"', config)
    speed_match = re.search(r'STUDIO_CODEX_PICKER_SPEEDS = (\[[^;]+\]);', config)
    if not speed_match:
        raise ValueError("Studio picker speeds are missing")
    speeds = json.loads(speed_match[1])
    overrides = json.loads(re.search(r'STUDIO_CODEX_SPEED_OVERRIDES = (\{[^;]+\});', config)[1])
    available = {model["slug"]: model for model in catalog["models"]}
    if not models:
        raise ValueError("Studio Codex models are missing")
    selected = []
    for slug, name in models:
        source_slug = slug if slug in available else CATALOG_FALLBACK_SOURCES.get(slug)
        if source_slug not in available:
            raise ValueError("The matching Codex release does not contain all Studio models")
        original = available[source_slug]
        if not original.get("supported_reasoning_levels"):
            raise ValueError("Codex model metadata is incomplete")
        if slug == "gpt-6.3-astra" and "persistent" not in {e["effort"] for e in original["supported_reasoning_levels"]}:
            raise ValueError("Astra requires a Codex release with native Persistent support")
        for speed in overrides.get(slug, speeds):
            entry = copy.deepcopy(original)
            entry["slug"] = f"{slug}@{speed}"
            entry["display_name"] = name if speed == "standard" else f"{name} {speed.capitalize()}"
            entry["description"] = f"{speed.capitalize()} speed via 9Router: OpenAI API first, then Codex OAuth. Choose Thinking separately."
            if slug == "gpt-6.3-astra":
                entry["description"] = f"{speed.capitalize()} speed via 9Router. Choose Light through Max or Persistent."
            entry["priority"] = len(selected) + 1
            # The alias selects speed. Do not expose a second, conflicting speed
            # control or let a catalog default override the router selection.
            entry["default_service_tier"] = None
            entry["service_tiers"] = []
            entry["additional_speed_tiers"] = []
            selected.append(entry)
    return {"models": selected}


def main():
    version, destination = sys.argv[1:]
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise SystemExit("Expected a stable Codex CLI version such as 0.177.3")
    path = pathlib.Path(destination)
    if not path.is_absolute():
        raise SystemExit("Destination must be absolute")
    source = f"https://raw.githubusercontent.com/openai/codex/rust-v{version}/codex-rs/models-manager/models.json"
    with urllib.request.urlopen(source, timeout=30) as response:
        catalog = json.load(response)
    root = pathlib.Path(__file__).resolve().parents[1]
    config = (root / "open-sse/config/studioControls.js").read_text()
    selected = build_catalog(catalog, config)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".next")
    temporary.write_text(json.dumps(selected, indent=2) + "\n")
    temporary.replace(path)
    print(json.dumps({"source": source, "path": str(path), "models": [m["slug"] for m in selected["models"]]}))


if __name__ == "__main__":
    main()
