#!/usr/bin/env python3
"""Install and qualify stable upstream token-saver releases for the Studio router."""
import argparse
import base64
import concurrent.futures
import datetime
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import platform
import plistlib
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
from urllib.parse import quote
from urllib.request import Request, urlopen

HERE = Path(__file__).resolve().parent
DATA = Path(os.environ.get("DATA_DIR", Path.home() / ".9router"))
ROOT = Path(os.environ.get("STUDIO_SAVER_ROOT", DATA / "token-savers"))
REPOS = {"ponytail": "DietrichGebert/ponytail", "caveman": "JuliusBrussee/caveman",
         "headroom": "headroomlabs-ai/headroom", "rtk": "rtk-ai/rtk"}
LABEL = "com.sickmeyer.9router-token-saver-updates"
SEMVER = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)$")


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")


def atomic_json(p, obj):
    with tempfile.NamedTemporaryFile(dir=p.parent, delete=False, mode="w") as f:
        json.dump(obj, f, indent=2)
        f.write("\n")
    os.replace(f.name, p)


def fetch(url, limit=48 * 1024 * 1024):
    with urlopen(Request(url, headers={"User-Agent": "9Router-Studio-token-savers"}), timeout=60) as response:
        data = response.read(limit + 1)
    if len(data) > limit:
        raise ValueError("Upstream artifact exceeded the size limit")
    return data


def release(tool):
    api = "https://api.github.com/repos/" + REPOS[tool]
    rel = json.loads(fetch(api + "/releases/latest"))
    # Projects can publish a companion executable or skill pack as a separate release.
    if not SEMVER.fullmatch(rel["tag_name"]) or rel.get("prerelease") or rel.get("draft"):
        for page in range(1,11):
            published=json.loads(fetch(api + "/releases?per_page=100&page=" + str(page)))
            stable=[r for r in published if not r["draft"] and not r["prerelease"] and SEMVER.fullmatch(r["tag_name"])]
            if stable:
                rel=max(stable,key=lambda r:tuple(map(int,SEMVER.fullmatch(r["tag_name"]).groups())))
                break
            if len(published)<100:break
    tag = rel["tag_name"]
    if rel.get("draft") or rel.get("prerelease") or not SEMVER.fullmatch(tag):
        raise ValueError("Invalid stable release for " + tool)
    revision = json.loads(fetch(api + "/commits/" + quote(tag, safe="")))["sha"]
    if not re.fullmatch("[0-9a-f]{40}", revision):
        raise ValueError("Invalid release revision")
    return {"tag": tag, "sha": revision, "assets": rel["assets"]}


def release_file(info, name):
    asset = next(a for a in info["assets"] if a["name"] == name)
    data = fetch(asset["browser_download_url"])
    if len(data) != asset["size"] or "sha256:" + hashlib.sha256(data).hexdigest() != asset["digest"]:
        raise ValueError("Release asset digest mismatch for " + name)
    return data


def source_file(tool, release_info, relative):
    url = "https://raw.githubusercontent.com/" + REPOS[tool] + "/" + release_info["sha"] + "/" + relative
    return fetch(url, 256 * 1024).decode("utf-8")


def skill(tool, rel, name):
    text = source_file(tool, rel, "skills/" + name + "/SKILL.md")
    header = re.match(r"\A---\s*\n.*?\n---\s*\n", text, flags=re.S)
    if not header:
        raise ValueError("Invalid upstream skill for " + name)
    return text[header.end():].strip()


def python_runtime(info):
    architecture = "arm64" if platform.machine() == "arm64" else "x86_64"
    version = info["tag"].lstrip("v")
    name = next(a["name"] for a in info["assets"] if a["name"].endswith(architecture + ".whl")
                and "macosx" in a["name"] and a["name"].startswith("headroom_ai-" + version + "-"))
    digest = next(a["digest"] for a in info["assets"] if a["name"] == name)
    runtimes = ROOT / "runtimes"
    runtimes.mkdir(exist_ok=True)
    link = runtimes / digest.split(":")[1]
    if link.is_symlink() and (link / "ready.json").is_file():
        return (link / "bin/python").absolute()
    directory = Path(tempfile.mkdtemp(prefix="headroom-" + version + "-", dir=runtimes))
    wheel = directory / name
    wheel.write_bytes(release_file(info, name))
    subprocess.run([str(DATA / "headroom/bin/python"), "-m", "venv", str(directory)], check=True, timeout=120)
    py = directory / "bin/python"
    subprocess.run([str(py), "-m", "pip", "install", "--disable-pip-version-check", "--quiet", str(wheel)],
                   check=True, timeout=750, env={**os.environ, "PIP_CACHE_DIR": str(ROOT / "pip-cache")})
    installed = subprocess.check_output([str(py), "-c", "import importlib.metadata as m;print(m.version('headroom-ai'))"], text=True).strip()
    if installed != version:
        raise ValueError("Unexpected installed Headroom version")
    freeze = subprocess.check_output([str(py), "-m", "pip", "freeze"], text=True)
    atomic_json(directory / "ready.json", {"version": version, "wheel": digest, "dependencies": freeze.splitlines()})
    link.symlink_to(directory.name)
    return (link / "bin/python").absolute()


def caveman_engine(candidate, rel):
    tag = source_file("caveman", rel, "packages/cli/BINARY_RELEASE").strip()
    if not re.fullmatch(r"bin-v[0-9]+\.[0-9]+\.[0-9]+", tag):
        raise ValueError("Invalid Caveman companion release")
    published = json.loads(fetch("https://api.github.com/repos/" + REPOS["caveman"] + "/releases/tags/" + tag))
    if published["draft"] or published["tag_name"] != tag:
        raise ValueError("Unpublished Caveman companion release")
    checks = release_file(published, "checksums.txt")
    signature = json.loads(release_file(published, "checksums.txt.keysig"))
    proof = signature["messageSignature"]
    if (signature["mediaType"] != "application/vnd.dev.sigstore.bundle.v0.3+json"
            or proof["messageDigest"]["algorithm"] != "SHA2_256"
            or base64.b64decode(proof["messageDigest"]["digest"], validate=True) != hashlib.sha256(checks).digest()):
        raise ValueError("Invalid Caveman companion checksum signature envelope")
    with tempfile.TemporaryDirectory(dir=candidate) as temp:
        key, sig, sums = [Path(temp) / n for n in ("key", "signature", "checksums")]
        key.write_text(source_file("caveman", rel, "packages/cli/BINARY_SIGNING_PUBKEY.pub"))
        sig.write_bytes(base64.b64decode(proof["signature"], validate=True)); sums.write_bytes(checks)
        subprocess.run(["/usr/bin/openssl", "dgst", "-sha256", "-verify", str(key), "-signature", str(sig), str(sums)],
                       check=True, capture_output=True, timeout=10)
    digests = {}
    for line in checks.decode().splitlines():
        value, name = line.split("  ", 1)
        if name in digests or not re.fullmatch("[0-9a-f]{64}", value):
            raise ValueError("Invalid Caveman checksum manifest")
        digests[name] = value
    if digests.get("RELEASE") != hashlib.sha256((tag+"\n").encode()).hexdigest():
        raise ValueError("Caveman release binding mismatch")
    name = "caveman-engine_darwin_" + ("arm64" if platform.machine()=="arm64" else "amd64")
    binary = release_file(published, name)
    if hashlib.sha256(binary).hexdigest() != digests.get(name):
        raise ValueError("Caveman engine signature mismatch")
    executable = candidate / "caveman-engine"
    executable.write_bytes(binary); executable.chmod(0o700)
    atomic_json(candidate / "caveman-engine.json", {"release":tag,"sha256":digests[name]})


def ponytail_prompts(rel):
    # Use the release's own level renderer without starting any client hooks.
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp).resolve()
        for name in ("skills/ponytail/SKILL.md", "hooks/ponytail-config.js", "hooks/ponytail-instructions.js"):
            dest = root / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_text(source_file("ponytail", rel, name))
        script = """const levels = ['lite', 'full', 'ultra'];
const {getPonytailInstructions} = require('./hooks/ponytail-instructions.js');
process.stdout.write(JSON.stringify(Object.fromEntries(levels.map(level => [level, getPonytailInstructions(level)]))));"""
        rendered = subprocess.run(["node", "--permission", "--allow-fs-read="+str(root), "--no-addons", "-e", script],
                                  cwd=root, env={"PATH":os.environ.get("PATH", os.defpath)}, check=True,
                                  capture_output=True, text=True, timeout=10)
        levels = json.loads(rendered.stdout)
        if set(levels) != {"lite", "full", "ultra"} or len(set(levels.values())) != 3:
            raise ValueError("Ponytail release did not produce three distinct instruction sets")
        for level, prompt in levels.items():
            if not isinstance(prompt, str) or not 100 <= len(prompt) <= 65536 or level not in prompt[:150].lower():
                raise ValueError("Ponytail release did not render its selected level")
        return levels


def install_files(candidate, releases):
    caveman_engine(candidate, releases["caveman"])
    caveman = skill("caveman", releases["caveman"], "caveman")
    wenyan = skill("caveman", releases["caveman"], "megacave")
    prompts = {"ponytail": ponytail_prompts(releases["ponytail"]),
               "caveman": {"full": caveman, "lite": caveman + "\n\nUse complete sentences.",
                           "ultra": skill("caveman", releases["caveman"], "ultracave"),
                           **{level: wenyan for level in ("wenyan-lite", "wenyan", "wenyan-ultra")}}}
    for tool in ("caveman", "ponytail"):
        (candidate / (tool+"-LICENSE")).write_text(source_file(tool, releases[tool], "LICENSE"))
    atomic_json(candidate / "prompts.json", prompts)
    target = "aarch64" if platform.machine() == "arm64" else "x86_64"
    archive = release_file(releases["rtk"], "rtk-oss-" + target + "-apple-darwin.tar.gz")
    with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
        entry, = (m for m in tar if m.isfile() and Path(m.name).name == "rtk" and m.size <= 64 * 1024 * 1024)
        (candidate / "rtk").write_bytes(tar.extractfile(entry).read())
    (candidate / "rtk").chmod(0o700)
    output = subprocess.check_output([str(candidate / "rtk"), "--version"], timeout=5, text=True).strip()
    if output != "rtk " + releases["rtk"]["tag"].lstrip("v"):
        raise ValueError("Unexpected RTK executable version")
    (candidate / "runtime").symlink_to(python_runtime(releases["headroom"]).parents[1])
    shutil.copy2(HERE / "studio-headroom.py", candidate / "worker.py")


def fingerprint(releases):
    paths = ["scripts/studio-headroom.py", "scripts/studio-saver-update.py", "scripts/studio_saver_quality.py",
             "scripts/studio_saver_service.py", "scripts/studio_saver_cases.py", "scripts/studio_saver_benchmarks.py", "scripts/studio_saver_independent_cases.json", "open-sse/rtk/headroom.js", "open-sse/rtk/systemInject.js",
             "open-sse/rtk/studioSavers.js", "open-sse/handlers/chatCore.js", "tests/python/test_headroom_lossless.py",
             "tests/unit/studio-saver-policy.test.js", "tests/unit/studio-headroom-lossless.test.js",
             "tests/python/test_studio_saver_quality.py", "tests/python/test_studio_saver_update.py", "tests/unit/studio-fable-replay.test.js"]
    provenance = {tool: {"tag": rel["tag"], "sha": rel["sha"]} for tool, rel in releases.items()}
    digests = {p: hashlib.sha256((HERE.parent / p).read_bytes()).hexdigest() for p in paths}
    manifest = {"versions": {k: v["tag"] for k, v in provenance.items()}, "sources": provenance, "integration": digests}
    return hashlib.sha256(json.dumps(manifest, sort_keys=True).encode()).hexdigest(), manifest


def service_health(prefix, manifest):
    with urlopen("http://127.0.0.1:8787/" + prefix + "health", timeout=20) as response:
        if response.headers.get("X-9Router-Saver-Service") != "managed":
            raise ValueError("Unexpected local token saver service")
        expected = hashlib.sha256(json.dumps(manifest, sort_keys=True).encode()).hexdigest()
        if response.headers.get("X-9Router-Saver-Release") != expected:
            raise ValueError("Managed worker is serving a different token saver release")
        health = json.load(response)
    if health.get("mode") != "verified-lossless-v1" or health.get("version") != manifest["versions"]["headroom"].lstrip("v"):
        raise ValueError("Managed worker version mismatch")


def change_current(bundle_id):
    link = ROOT / "next"
    link.unlink(missing_ok=True)
    link.symlink_to(Path("releases") / bundle_id)
    link.replace(ROOT / "current")


def update(check_only=False):
    ROOT.mkdir(parents=True, exist_ok=True, mode=0o700)
    lock = (ROOT / "update.lock").open("a")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("Another token saver update is running")
        return
    state = {"checkedAt": now(), "phase": "checking"}
    current = ROOT / "current"
    try:
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            releases = dict(zip(REPOS, pool.map(release, REPOS)))
        bundle_id, manifest = fingerprint(releases)
        state.update(latest=manifest["versions"], candidate=bundle_id)
        if current.is_symlink():
            active = json.loads((current / "manifest.json").read_text())
            state["active"] = current.resolve().name
            for k, tag in active["versions"].items():
                parse = lambda t: tuple(map(int, SEMVER.fullmatch(t).groups()))
                if parse(manifest["versions"][k]) < parse(tag):
                    raise ValueError("Upstream latest tag went backwards for " + k)
        supervised = (ROOT / "service-managed").exists()
        if state.get("active") == bundle_id:
            if supervised:
                service_health("", manifest)
            state["phase"] = "current"
        elif not check_only:
            state["phase"] = "qualifying"
            atomic_json(ROOT / "status.json", state)
            dest = ROOT / "releases" / bundle_id
            dest.parent.mkdir(exist_ok=True)
            if not (dest / "quality.json").exists():
                with tempfile.TemporaryDirectory(dir=ROOT, prefix="candidate-") as scratch:
                    candidate = Path(scratch) / "release"
                    candidate.mkdir()
                    install_files(candidate, releases)
                    atomic_json(candidate / "manifest.json", manifest)
                    env = {**os.environ, "HEADROOM_OFFLINE": "1", "DO_NOT_TRACK": "1",
                           "HEADROOM_CCR_SQLITE_PATH": str(Path(scratch)/"test.sqlite"),
                           "TIKTOKEN_CACHE_DIR": str(DATA / "headroom/cache/tiktoken"),
                           "STUDIO_RTK_BINARY": str(candidate / "rtk"), "STUDIO_CAVEMAN_ENGINE": str(candidate / "caveman-engine")}
                    subprocess.run([str(candidate/"runtime/bin/python"), str(HERE/"studio_saver_quality.py"), str(candidate)],
                                   check=True, env=env, timeout=1200)
                    if not (candidate / "quality.json").is_file():
                        raise ValueError("Candidate has no quality decision")
                    candidate.rename(dest)
            if supervised:
                service_health("bundles/" + bundle_id + "/", manifest)
            previous = state.get("active")
            change_current(bundle_id)
            try:
                if supervised:
                    service_health("", manifest)
            except Exception:
                if previous:
                    change_current(previous)
                raise
            state.update(phase="promoted", active=bundle_id, previous=previous, promotedAt=now())
        else:
            state["phase"] = "new-release"
        atomic_json(ROOT / "status.json", state)
        print(json.dumps(state))
    except Exception as error:
        state.update(phase="held", error=str(error)[:450])
        atomic_json(ROOT / "status.json", state)
        raise
    finally:
        lock.close()


def schedule():
    plist = Path.home() / "Library/LaunchAgents" / (LABEL + ".plist")
    log = Path.home() / "Library/Logs/9router-token-saver-updates.log"
    canonical = Path.home() / "Library/Application Support/9router-studio/source/scripts/studio-saver-update.py"
    calendar = json.loads(HERE.joinpath("studio-release-schedule.json").read_text())["tokenSavers"]
    spec = {"Label": LABEL, "ProgramArguments": ["/usr/bin/python3", str(canonical)],
            "StartCalendarInterval": calendar, "StandardOutPath": str(log), "StandardErrorPath": str(log),
            "EnvironmentVariables": {"PATH": "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"}}
    domain = "gui/" + str(os.getuid())
    encoded = plistlib.dumps(spec)
    loaded = subprocess.run(["launchctl", "print", domain + "/" + LABEL], capture_output=True).returncode == 0
    if plist.exists() and plist.read_bytes() == encoded and loaded:
        return
    if loaded:
        subprocess.run(["launchctl", "bootout", domain + "/" + LABEL], check=True)
    plist.write_bytes(encoded)
    subprocess.run(["launchctl", "bootstrap", domain, str(plist)], check=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--install-schedule", action="store_true")
    args = parser.parse_args()
    if args.install_schedule:
        schedule()
    else:
        update(args.check)
