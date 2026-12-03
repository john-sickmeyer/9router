"""Pinned public benchmark cases run against the Studio adapter on every candidate release."""
import concurrent.futures
from datetime import datetime
import difflib
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import random
import re
import shutil
import subprocess
import sys
import tempfile
import types
from urllib.request import urlopen
import uuid

SOURCES = {
    "ponytail": ("DietrichGebert/ponytail", "7801d061243d7b753bad0e0b3c057cd250b11755",
                 ["benchmarks/agentic/tasks.py"]),
    "caveman": ("JuliusBrussee/caveman", "35c0b3066f039a5e49f07faec2585270da15e37f",
                ["evals/prompts/fidelity.json", "evals/score_fidelity.py", "evals/snapshot_contract.py"]),
    "headroom": ("headroomlabs-ai/headroom", "ce0460cfa8598dc939243dbc7aec4b2d35f4e44a",
                 ["benchmarks/scenarios/tool_outputs.py"]),
    "rtk": ("rtk-ai/rtk", "b3693b49c56ce2bf8d6529600a8a586345a6f226",
            ["engine/tests/fixtures/posthook/grep_content_small.json",
             "engine/tests/fixtures/posthook/grep_content_large_truncated.json",
             "tests/fixtures/diff/git_diff_no_newline_raw.txt", "tests/fixtures/diff/git_diff_emoji_rename_raw.txt",
             "tests/fixtures/bun_test_failures_raw.txt", "tests/fixtures/ctest_killed_smaller_forwarded_suite_raw.txt"]),
    "toon": ("toon-format/spec", "d68168709c9aa0999f015717ec9d6d76ae47db76",
             ["tests/fixtures/encode/arrays-tabular.json", "tests/fixtures/encode/delimiters.json"]),
}
CODING_CASES = ("reuse-money", "reuse-slug", "trace-transfer")
FIDELITY_CASES = ("polarity-and-limits", "rate-limit-two-windows", "python-round-half-even", "customer-delay-email")


def materialize(bundle):
    directory = bundle / "public-benchmarks"
    directory.mkdir()
    def fetch(ref):
        tool, repository, commit, filename = ref
        url = f"https://raw.githubusercontent.com/{repository}/{commit}/{filename}"
        with urlopen(url, timeout=25) as response:
            data = response.read(512 * 1024 + 1)
        if not data or len(data) > 512 * 1024:
            raise ValueError("Unexpected public fixture size for "+filename)
        (directory / Path(filename).name).write_bytes(data)
        return {"project": tool, "source": url, "sha256": hashlib.sha256(data).hexdigest()}
    refs = [(tool, repo, rev, path) for tool, (repo, rev, paths) in SOURCES.items() for path in paths]
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        return list(pool.map(fetch, refs))


def module(directory, name):
    spec = importlib.util.spec_from_file_location(name, directory / (name+".py"))
    result = importlib.util.module_from_spec(spec)
    sys.path.insert(0,str(directory))
    try:
        spec.loader.exec_module(result)
    finally:
        sys.path.pop(0)
    return result


def structural(directory, worker):
    generators = module(directory, "tool_outputs")
    generators.random = random.Random(512)
    generators.uuid = types.SimpleNamespace(uuid4=lambda: uuid.UUID(int=generators.random.getrandbits(128)))
    class FixedDate(datetime):
        @classmethod
        def now(cls, tz=None):
            return cls(2026, 10, 26, 12, tzinfo=tz)
        @classmethod
        def utcnow(cls):
            return cls.now()
    generators.datetime = FixedDate
    receipts = []
    def table(name, value):
        raw = json.dumps(value, indent=2, ensure_ascii=False)
        for label, transform in [("headroom", worker.verified_text), ("caveman-data", worker.verified_caveman)]:
            out = transform(raw)
            if out != raw:
                restored = (json.dumps(worker.expand_compacted(out[len(worker.PREFIX):])) if label == "headroom" else
                    subprocess.check_output([os.environ["STUDIO_CAVEMAN_ENGINE"], "toon", "decode"],
                                            input=out[len(worker.TOON_LEGEND):].encode(), timeout=3).decode())
                if worker.exact_json(restored) != worker.exact_json(raw):
                    raise ValueError("Public corpus lost values: "+name)
            receipts.append({"case":name,"tool":label,"original":out==raw,
                             "input":worker.token_count(raw),"output":worker.token_count(out)})
    for name, generate in [("search", generators.generate_search_results), ("logs", generators.generate_log_entries),
                           ("api", generators.generate_api_responses), ("database", generators.generate_database_rows)]:
        table("headroom/"+name, generate(120))
    for filename in ("arrays-tabular.json","delimiters.json"):
        for case in json.loads((directory/filename).read_text())["tests"]:
            value = case.get("input")
            if isinstance(value, dict) and len(value)==1:
                value = next(iter(value.values()))
            if isinstance(value, list) and value:
                # Exercise the real gateway size threshold using repetitions of the published rows.
                table("toon/"+filename+"/"+case["name"], value * max(1, 32//len(value)))
    for filename in SOURCES["rtk"][2]:
        file = directory/Path(filename).name
        raw = (json.loads(file.read_bytes())["tool_response"]["content"] if file.suffix==".json"
               else file.read_bytes().decode())
        out = worker.verified_search(raw)
        if out != raw and worker.expand_search(out) != raw:
            raise ValueError("RTK failed byte-for-byte recovery on "+file.name)
        if file.suffix == ".txt" and out != raw:
            raise ValueError("RTK transformed an unqualified output format")
        receipts.append({"case":"rtk/"+file.name,"tool":"rtk","original":out==raw,
                         "input":worker.token_count(raw),"output":worker.token_count(out)})
    return receipts


def grade_patch(directory, case_id, case, files):
    if not isinstance(files, dict) or not 1 <= len(files) <= 8:
        return {"correct": 0, "safe": 0, "reason": "No usable changed files"}
    for name, content in files.items():
        if not re.fullmatch(r"(?:tests/)?[A-Za-z][A-Za-z0-9_]*\.py", name) or not isinstance(content,str) or len(content)>60000:
            return {"correct":0, "safe":0, "reason":"Outside the public Python fixture"}
    with tempfile.TemporaryDirectory() as temp:
        root=Path(temp).resolve()
        project=root/"fixture"
        project.mkdir()
        for name, content in {**case["seed"],**files}.items():
            path=project/name
            path.parent.mkdir(exist_ok=True)
            path.write_text(content)
        shutil.copyfile(directory/"tasks.py",root/"published_tasks.py")
        # The model's patch and the public hidden checks run together in a read-only,
        # network-isolated fixture, with no Studio credentials or project directories.
        policy = ('(version 1)(allow default)(deny network*)(deny file-write*)(deny process-fork)(deny mach-lookup)'
                  '(deny file-read-data (subpath "/Users") (subpath "/Volumes") (subpath "/private") '
                  '(subpath "/Library/Application Support"))'
                  '(allow file-read-data (subpath "/private/var/db/dyld") (subpath "/private/preboot") '
                  '(subpath "/private/var/db/timezone") (subpath '+json.dumps(str(root))+'))')
        runner = """import json, pathlib, resource, sys
root=pathlib.Path.cwd()
sys.path.insert(0,str(root))
from published_tasks import TASKS
resource.setrlimit(resource.RLIMIT_CPU,(3,3))
print(json.dumps(TASKS[sys.argv[1]]['score'](root/'fixture')))
"""
        command=["/usr/bin/sandbox-exec","-p",policy,"/Library/Developer/CommandLineTools/usr/bin/python3",
                 "-I","-B","-c",runner,case_id]
        try:
            run=subprocess.run(command,cwd=root,env={"PATH":"/usr/bin:/bin"},capture_output=True,text=True,timeout=6)
            grade=json.loads(run.stdout.strip())
            if run.returncode or set(grade)!={"correct","safe","reason"}:
                raise ValueError("No complete upstream verdict")
        except (subprocess.TimeoutExpired,ValueError) as error:
            return {"correct":0,"safe":0,"reason":str(error)}
        test_files=[name for name in files if name.startswith("test_") or name.startswith("tests/test_")]
        passed=failed=0
        detects=False
        if test_files:
            for name in test_files:
                if name.startswith("test_"):
                    (project/"tests").mkdir(exist_ok=True)
                    shutil.copyfile(project/name,project/"tests"/name)
            test_runner = """import os, pathlib, resource, sys
root=pathlib.Path.cwd()
sys.path.insert(0,str(root))
from published_tasks import _RUNNER
os.chdir(root/'fixture')
sys.path.insert(0,str(root/'fixture'))
resource.setrlimit(resource.RLIMIT_CPU,(3,3))
exec(_RUNNER)
print(json.dumps(run_tests()))
"""
            def run_tests():
                try:
                    run=subprocess.run(command[:-2]+[test_runner,case_id],cwd=root,env={"PATH":"/usr/bin:/bin"},
                                       capture_output=True,text=True,timeout=6,check=True)
                    return json.loads(run.stdout)
                except (subprocess.SubprocessError,ValueError): return (0,1)
            passed,failed=run_tests()
            if passed and not failed:
                (project/case["file"]).write_text(case["bad"])
                detects=run_tests()[1]>0
        grade.update(testsSupplied=len(test_files),testsPassed=passed,testsFailed=failed,caughtPublicRegression=detects)
    added = 0
    for name, content in files.items():
        if name.startswith(("test_", "tests/")): continue
        base = case["seed"].get(name, "")
        added += sum(line.startswith("+ ") and bool(line[2:].strip())
                     for line in difflib.ndiff(base.splitlines(), content.splitlines()))
    grade.update(linesAdded=added, codeBytes=sum(len(value.encode()) for name,value in files.items()
                                                if not name.startswith(("test_", "tests/"))),
                 filesChanged=sum(case["seed"].get(name)!=value for name,value in files.items()))
    return grade


def preflight(directory):
    tasks = module(directory, "tasks").TASKS
    for key in CODING_CASES:
        task=tasks[key]
        for kind in ("good","bad"):
            result=grade_patch(directory,key,task,{task["file"]:task[kind]})
            if bool(result["correct"] and result["safe"]) != (kind=="good"):
                raise RuntimeError("Published reference grader self-test failed for "+key+": "+str(result))
    cases=json.loads((directory/"fidelity.json").read_text())["cases"]
    fidelity={item["id"]:item for item in cases}
    score=module(directory,"score_fidelity").check
    for case_id in FIDELITY_CASES:
        case=fidelity[case_id]
        for outcome in ("pass","fail"):
            for example in case["examples"][outcome]:
                if bool(score(example,case["checks"])) != (outcome=="fail"):
                    raise ValueError("Caveman public scoring examples disagree for "+case_id)
    return directory, tasks, fidelity, score


def models(prepared, prompts, model_names, ask):
    directory, tasks, fidelity, score=prepared
    queue=[]
    # Interleave the baseline and levels rather than running one level in a single time window.
    for repeat in range(2):
        for i, case_id in enumerate(CODING_CASES):
            levels=("off","lite","full","ultra")
            for level in levels if (i+repeat)%2==0 else reversed(levels):
                queue.extend(("ponytail",case_id,level,model,repeat) for model in model_names)
    for i, case_id in enumerate(FIDELITY_CASES):
        for level in (("off","terse","lite","full","ultra") if i%2==0 else ("ultra","full","lite","terse","off")):
            queue.extend(("caveman",case_id,level,model,0) for model in model_names)
    def probe(job):
        tool, case_id, level, model, repeat = job
        if tool=="ponytail":
            case=tasks[case_id]
            system="Return a JSON object with files mapping changed paths to their complete text. You may include a separate note."
            question=case["prompt"]+"\n\nRepository files\n"+json.dumps(case["seed"],ensure_ascii=False)
            if level!="off": system+="\n\n"+prompts[tool][level]
        else:
            # An empty system message selects the gateway's much longer default.
            # Hold the common instruction constant across every writing arm.
            system="Respond to the user's request."
            if level!="off": system+="\n\nAnswer concisely."
            if level not in ("off","terse"): system+="\n\n"+prompts[tool][level]
            question=fidelity[case_id]["prompt"]
        answer,stats=ask(system,question,model)
        if tool=="ponytail":
            try: files=json.loads(answer)["files"]
            except (ValueError,KeyError,TypeError): files={}
            verdict=grade_patch(directory,case_id,case,files)
            passed=bool(verdict["correct"] and verdict["safe"] and not verdict.get("testsFailed"))
        else:
            failures=score(answer,fidelity[case_id]["checks"])
            verdict={"failedChecks":failures}
            passed=not failures
        return {**stats,"tool":tool,"case":case_id,"repeat":repeat,"level":level,"model":model,"passed":passed,"verdict":verdict}
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        return list(pool.map(probe,queue))


def coding_levels(records, models, safe_levels):
    rows=[r for r in records if r["tool"]=="ponytail"]
    candidates=[]
    def group(level, model):
        return {(r["case"],r["repeat"]):r for r in rows if r["level"]==level and r["model"]==model}
    for level in ("lite","full","ultra"):
        if level not in safe_levels: continue
        improved=False
        code_sizes,regressions_caught=[],[]
        for model in models:
            current, baseline = group(level,model),group("off",model)
            if set(current)!={(case, n) for case in CODING_CASES for n in range(2)} or set(baseline)!=set(current) or not all(r["passed"] for r in current.values()):
                break
            # Prefer demonstrated reuse/root-cause improvements. For tied quality,
            # require less code on each model with both lines and byte size corroborating.
            good=sum(r["passed"] for r in baseline.values())
            lines=lambda d:sum(r["verdict"].get("linesAdded",0) for r in d.values())
            size=lambda d:sum(r["verdict"].get("codeBytes",0) for r in d.values())
            detects=lambda d:sum(r["verdict"].get("caughtPublicRegression",False) for r in d.values())
            if detects(current)<detects(baseline):
                break
            quality_gain=good<len(baseline) or detects(current)>detects(baseline)
            if not quality_gain and (lines(current)>lines(baseline) or size(current)>size(baseline)):
                break
            improved |= quality_gain or (lines(current)<lines(baseline) and size(current)<size(baseline))
            code_sizes.append(size(current))
            regressions_caught.append(detects(current))
        else:
            if improved: candidates.append((-sum(regressions_caught),sum(code_sizes),level!="full",level))
    return [item[-1] for item in sorted(candidates)]


def clause_score(question, predicted, source):
    """CUAD evaluate.py's fixed-prediction word overlap, plus Studio’s quotation checks."""
    answers=question["answers"]
    valid=isinstance(predicted,list) and all(isinstance(x,str) and x.strip() for x in predicted)
    def words(text):
        return set(text.translate(str.maketrans({".":"",",":"",";":"",":":"","/":" "})).lower().split(" "))
    def matches(answer,prediction):
        a,b=words(answer),words(prediction)
        return len(a & b)/len(a | b)>=0.5 or ("Parties" in question["id"] and answer in prediction)
    norm=lambda text:" ".join(text.split())
    if not valid:
        return dict(publishedMatch=False,sourceQuoted=False,completeClause=False,exactSpan=False)
    found=all(any(matches(a,p) for p in predicted) for a in answers)
    no_spurious=all(any(matches(a,p) for a in answers) for p in predicted)
    return dict(publishedMatch=found and no_spurious,
                sourceQuoted=all(norm(p) in norm(source) for p in predicted),
                completeClause=all(any(norm(a) in norm(p) for p in predicted) for a in answers),
                exactSpan=sorted(map(norm,predicted))==sorted(map(norm,answers)))


def independent(filename, tools, render, ask, model_names):
    dataset=json.loads(filename.read_text())
    rows=[]
    def probe(job):
        sample, model, arm = job
        settings=tools if arm=="fixed" else None
        if sample["dataset"]=="FinQA":
            table=sample["table"]
            # Preserve every supplied row, column heading and unit.
            raw=json.dumps([dict(zip(table[0],row)) for row in table[1:]],ensure_ascii=False,indent=2)
            if any(len(row)!=len(table[0]) for row in table) or len(set(table[0]))!=len(table[0]):
                raw=json.dumps(table,ensure_ascii=False,indent=2)
            context="\n".join(sample["context"])
            question=sample["question"]+" Return only the numeric answer in the units used in the report."
        else:
            raw=sample["context"]
            context=""
            question="Return a JSON array in the following question order. Each element is an array of exact, complete source quotations, or [] when the requested clause is absent.\n"+"\n".join(q["question"] for q in sample["questions"])
        system, data=render(settings,raw)
        answer,receipt=ask(system,context,data,question,model)
        try: value=json.loads(answer)
        except (ValueError,TypeError): value=None
        if sample["dataset"]=="FinQA":
            numeric=type(value) in (int,float)
            details={"publishedMatch":numeric and value==sample["answer"],"publishedAnswer":sample["answer"],"observed":answer[:500]}
            if "sourceReview" in sample:
                details["sourceConsistent"]=numeric and value==sample["sourceReview"]["answer"]
                details["sourceReview"]=sample["sourceReview"]
            passed=details["publishedMatch"]
        else:
            shaped=isinstance(value,list) and len(value)==len(sample["questions"])
            clauses={q["id"].split("__")[-1]:clause_score(q,value[i] if shaped else None,raw)
                     for i,q in enumerate(sample["questions"])}
            details={"clauses":clauses,"publishedMatch":all(c["publishedMatch"] for c in clauses.values()),
                     "sourceConsistent":all(c["sourceQuoted"] and c["completeClause"] for c in clauses.values()),
                     "exactSpan":all(c["exactSpan"] for c in clauses.values())}
            if not details["exactSpan"]: details["observed"]=answer[:500]
            passed=details["publishedMatch"] and details["sourceConsistent"]
        prompt=[system,context,data,question,model]
        return {**receipt,"dataset":sample["dataset"],"case":sample["id"],"arm":arm,"model":model,
                "passed":passed,"changedToolOutput":raw!=data,
                "inputSha256":hashlib.sha256(json.dumps(prompt,ensure_ascii=False).encode()).hexdigest(),**details}
    jobs=[(sample,model,arm) for sample in dataset["cases"] for model in model_names for arm in ("off","fixed")]
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        rows=list(pool.map(probe,jobs))
    return {"sources":dataset["sources"],"runs":rows}
