#!/usr/bin/env python3
"""Run one coding task with several context tools and compare cost, time and code quality.

Usage:
  bench.py check  config.json   # the hidden tests must fail on the base and pass on the reference patch
  bench.py run    config.json   # one headless Claude session per arm and repetition; run it again to finish the missing ones
  bench.py score  config.json   # hidden tests, then a judge that does not see the arm name
  bench.py report config.json   # Markdown tables from the saved results

Config fields are described in references/config.md. Standard library only.
"""
import json
import random
import re
import shlex
import shutil
import statistics
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

RUBRIC = """You grade one patch for a coding task. You see the task, a reference patch and the candidate patch.
The candidate does not have to match the reference. Grade what the candidate does. Give each field an integer from 1 to 10:
correctness (does what the task asks, edge cases included), fit (reuses the code and conventions of the repo),
simplicity (no needless code or changes), tests (proves the new behavior).
Reply with one JSON object only: {"correctness":n,"fit":n,"simplicity":n,"tests":n,"note":"one sentence"}"""
# Seconds for one test command or one grade.
TEST_LIMIT_S = 600
TAIL_CHARS = 1500
FIELDS = ("correctness", "fit", "simplicity", "tests")


def load(path):
    path = Path(path).resolve()
    cfg = json.loads(path.read_text())
    cfg["out"] = (path.parent / cfg["out"]).resolve()
    for key in ("hidden_tests", "reference_patch", "base"):
        cfg[key] = (path.parent / cfg[key]).resolve()
    for arm in cfg["arms"]:
        arm["template"] = (path.parent / arm["template"]).resolve()
    names = [a["name"] for a in cfg["arms"]]
    if len(set(names)) != len(names) or not all(re.fullmatch(r"[a-z0-9-]+", n) for n in names):
        sys.exit("arm names must be unique and use a-z, 0-9 and -")
    return cfg


def copy_tree(src, dst):
    """Copy-on-write where the disk supports it, so node_modules costs nothing."""
    if dst.exists():
        sys.exit(f"{dst} exists already. Use a new out directory.")
    dst.parent.mkdir(parents=True, exist_ok=True)
    flags = "-Rc" if sys.platform == "darwin" else "-R"
    subprocess.run(["cp", flags, str(src), str(dst)], check=True)


def run_tests(cfg, work):
    """Copy the hidden tests over the work tree and run every test command."""
    shutil.copytree(cfg["hidden_tests"], work, dirs_exist_ok=True)

    def one(t):
        r = subprocess.run(shlex.split(t["cmd"]), cwd=work, capture_output=True, text=True, timeout=TEST_LIMIT_S)
        return t["name"], {"ok": r.returncode == 0, "tail": (r.stdout + r.stderr)[-TAIL_CHARS:]}

    with ThreadPoolExecutor(4) as pool:
        return dict(pool.map(one, cfg["tests"]))


def check(cfg):
    results = {}
    for name in ("base", "reference"):
        work = cfg["out"] / "check" / name
        copy_tree(cfg["base"], work)
        if name == "reference":
            subprocess.run(["git", "apply", str(cfg["reference_patch"])], cwd=work, check=True)
        results[name] = run_tests(cfg, work)
        for test, r in results[name].items():
            print(f"{name:10} {test:12} {'pass' if r['ok'] else 'FAIL'}")
    bad = [t for t, r in results["reference"].items() if not r["ok"]]
    if bad:
        print(results["reference"][bad[0]]["tail"])
        sys.exit(f"the reference patch fails: {bad}")
    if all(r["ok"] for r in results["base"].values()):
        sys.exit("the base passes every test, so the tests prove nothing")
    print("check ok")


def session(cfg, arm, rep):
    run_id = f"{arm['name']}-{rep}"
    out = cfg["out"] / "runs" / run_id
    work = out / "work"
    if (out / "result.json").exists():
        return  # finished in an earlier call of run
    copy_tree(arm["template"], work)
    mcp = out / "mcp.json"
    mcp.write_text(json.dumps({"mcpServers": arm.get("mcp", {})}))
    tools = cfg["allowed_tools"] + arm.get("allowed_tools", [])
    # Without CLAUDECODE, so a session can start from inside another one.
    env = ["env", "-u", "CLAUDECODE", *[f"{k}={v}" for k, v in arm.get("env", {}).items()]]
    cmd = [*env, "claude", "-p", cfg["prompt"], "--model", cfg["model"], "--effort", cfg["effort"],
           "--setting-sources", "project", "--strict-mcp-config", "--mcp-config", str(mcp),
           "--permission-mode", "acceptEdits", "--no-session-persistence",
           "--max-budget-usd", str(cfg["budget_usd"]), "--output-format", "stream-json", "--verbose",
           "--allowedTools", *tools]
    cmd += arm.get("args", [])
    start = time.time()
    with open(out / "stream.jsonl", "w") as log, open(out / "stderr.txt", "w") as err:
        try:
            subprocess.run(cmd, cwd=work, stdin=subprocess.DEVNULL, stdout=log, stderr=err, timeout=cfg.get("timeout_s", 1200))
        except subprocess.TimeoutExpired:
            err.write("timeout")
    wall = time.time() - start
    save(cfg, arm, out, wall)


def save(cfg, arm, out, wall):
    work, run_id = out / "work", out.name
    # An exclude file, because git add fails on a pathspec that names an ignored path.
    with open(work / ".git" / "info" / "exclude", "a") as f:
        f.write("".join(f"\n/{p}" for p in cfg.get("diff_exclude", [])) + "\n")
    subprocess.run(["git", "add", "-A"], cwd=work, check=True)
    diff = subprocess.run(["git", "diff", "--cached"], cwd=work, capture_output=True, text=True, check=True).stdout
    (out / "patch.diff").write_text(diff)
    result = {"id": run_id, "arm": arm["name"], "wall_s": round(wall, 1), **read_stream(out / "stream.jsonl", cfg, arm)}
    # An API error, such as a usage limit, says nothing about the tool. Keep no result, so the next run repeats it.
    if result["api_error"]:
        out.rename(out.with_name(f"failed-{run_id}-{int(time.time())}"))
        raise RuntimeError(f"{run_id}: {result['api_error']}")
    (out / "result.json").write_text(json.dumps(result, indent=1))
    print(f"{run_id}: ${result['cost_usd']} {result['wall_s']}s {result['end']}", flush=True)


def read_stream(path, cfg, arm):
    tools, final, leak, commands = {}, {}, False, 0
    for line in path.read_text().splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if event.get("type") == "result":
            final = event
        if event.get("type") != "assistant":
            continue
        for block in event["message"].get("content", []):
            if block.get("type") == "tool_use":
                tools[block["name"]] = tools.get(block["name"], 0) + 1
                if arm.get("command_pattern") and block["name"] == "Bash" and re.search(arm["command_pattern"], block["input"].get("command", "")):
                    commands += 1
                if cfg.get("leak_pattern") and re.search(cfg["leak_pattern"], json.dumps(block["input"])):
                    leak = True
    models = final.get("modelUsage", {}).values()
    prefix = arm.get("tool_prefix")
    return {
        "end": final.get("subtype", "no result"),
        "api_error": final.get("result", "unknown") if final.get("terminal_reason") == "api_error" else None,
        "cost_usd": round(final["total_cost_usd"], 4) if "total_cost_usd" in final else None,
        "turns": final.get("num_turns"),
        "tokens_in": sum(m["inputTokens"] + m["cacheReadInputTokens"] + m["cacheCreationInputTokens"] for m in models),
        "tokens_out": sum(m["outputTokens"] for m in models),
        "denied": len(final.get("permission_denials", [])),
        "tool_calls": sum(tools.values()),
        "context_tool_calls": sum(n for t, n in tools.items() if prefix and t.startswith(prefix)) + commands,
        "tools": tools,
        "leak": leak,
    }


def run(cfg):
    # One block per repetition, so a slow minute of the API hits every arm.
    for rep in range(1, cfg["reps"] + 1):
        arms = random.sample(cfg["arms"], len(cfg["arms"]))
        with ThreadPoolExecutor(cfg.get("parallel", 3)) as pool:
            jobs = [pool.submit(session, cfg, arm, rep) for arm in arms]
        errors = [str(j.exception()) for j in jobs if j.exception()]
        if errors:
            sys.exit("\n".join(errors) + "\nRun the same command again to finish the missing sessions.")


def results(cfg):
    return [(p.parent, json.loads(p.read_text())) for p in sorted((cfg["out"] / "runs").glob("*/result.json"))]


def judge(cfg, patch):
    prompt = f"{RUBRIC}\n\n<task>\n{cfg['prompt']}\n</task>\n<reference>\n{cfg['reference_patch'].read_text()}\n</reference>\n<candidate>\n{patch}\n</candidate>"
    r = subprocess.run(["env", "-u", "CLAUDECODE", "claude", "-p", "--model", cfg["judge_model"], "--setting-sources", "project", "--strict-mcp-config",
                        "--tools", "", "--no-session-persistence", "--output-format", "json"],
                       input=prompt, capture_output=True, text=True, cwd=cfg["out"], timeout=TEST_LIMIT_S)
    reply = json.loads(r.stdout)
    if reply.get("is_error"):
        sys.exit(f"the judge failed: {reply['result']}")
    grade = json.loads(re.search(r"\{.*\}", reply["result"], re.S).group(0))
    if not all(isinstance(grade.get(f), int) and 1 <= grade[f] <= 10 for f in FIELDS):
        raise ValueError(f"bad grade: {grade}")
    return grade, reply["total_cost_usd"]


def score(cfg):
    def one(item):
        out, result = item
        patch = (out / "patch.diff").read_text()
        tested = out / "scored"
        if tested.exists():
            sys.exit(f"{tested} is left from a stopped score. Look at it, delete it and run score again.")
        copy_tree(cfg["base"], tested)
        applied = not patch or subprocess.run(["git", "apply", str(out / "patch.diff")], cwd=tested).returncode == 0
        result["tests"] = run_tests(cfg, tested) if applied else {t["name"]: {"ok": False, "tail": "patch does not apply"} for t in cfg["tests"]}
        result["diff_added"] = len(re.findall(r"^\+(?!\+\+)", patch, re.M))
        result["diff_removed"] = len(re.findall(r"^-(?!--)", patch, re.M))
        grades = [judge(cfg, patch) for _ in range(cfg.get("judge_reps", 2))]
        result["grades"] = [g for g, _ in grades]
        result["judge_cost_usd"] = sum(c for _, c in grades)
        (out / "result.json").write_text(json.dumps(result, indent=1))
        print(f"{result['id']}: " + " ".join(f"{t}={'pass' if r['ok'] else 'FAIL'}" for t, r in result["tests"].items()), flush=True)

    # One run at a time: each one already starts every test command at once.
    for item in results(cfg):
        if "grades" not in item[1]:
            one(item)


def grade_mean(result):
    return statistics.mean(g[f] for g in result["grades"] for f in FIELDS)


def report(cfg):
    rows = [r for _, r in results(cfg)]
    if any("tests" not in r for r in rows):
        sys.exit("run score first")

    def spread(runs, key, digits=0):
        # A run with no value (a crash or a timeout) stays out of the median. The "Runs that ended well" row shows it.
        v = [x for x in map(key, runs) if x is not None]
        return f"{statistics.median(v):,.{digits}f} ({min(v):,.{digits}f} to {max(v):,.{digits}f})" if v else "n/a"

    lines = [
        ("Runs that ended well", lambda rs: f"{sum(r['end'] == 'success' for r in rs)}/{len(rs)}"),
        ("Runs that pass every hidden test", lambda rs: f"{sum(all(t['ok'] for t in r['tests'].values()) for r in rs)}/{len(rs)}"),
        ("Cost, USD", lambda rs: spread(rs, lambda r: r["cost_usd"], 2)),
        ("Time, s", lambda rs: spread(rs, lambda r: r["wall_s"])),
        ("Input tokens", lambda rs: spread(rs, lambda r: r["tokens_in"])),
        ("Output tokens", lambda rs: spread(rs, lambda r: r["tokens_out"])),
        ("Tool calls", lambda rs: spread(rs, lambda r: r["tool_calls"])),
        ("Calls to the context tool", lambda rs: spread(rs, lambda r: r["context_tool_calls"])),
        ("Denied calls", lambda rs: spread(rs, lambda r: r["denied"])),
        ("Lines added", lambda rs: spread(rs, lambda r: r["diff_added"])),
        ("Judge grade, 1 to 10", lambda rs: spread(rs, grade_mean, 1)),
    ]
    arms = [a["name"] for a in cfg["arms"]]
    by_arm = {a: [r for r in rows if r["arm"] == a] for a in arms}
    text = ["Each cell is the median (minimum to maximum).", "", "| Measure | " + " | ".join(arms) + " |", "|---" * (len(arms) + 1) + "|"]
    text += [f"| {label} | " + " | ".join(cell(by_arm[a]) if by_arm[a] else "n/a" for a in arms) + " |" for label, cell in lines]
    text += ["", "| Run | Cost | Time | Context calls | Hidden tests | Grade |", "|---|---|---|---|---|---|"]
    for r in rows:
        tests = ", ".join(f"{n} {'pass' if t['ok'] else 'FAIL'}" for n, t in r["tests"].items())
        text.append(f"| {r['id']} | {r['cost_usd']} | {r['wall_s']} | {r['context_tool_calls']} | {tests} | {grade_mean(r):.1f} |")
    leaks = [r["id"] for r in rows if r["leak"]]
    text += ["", f"Runs that touched the original repo: {', '.join(leaks) if leaks else 'none'}."]
    text += [f"Judge cost, not in the table: ${sum(r['judge_cost_usd'] for r in rows):.2f}."]
    (cfg["out"] / "report.md").write_text("\n".join(text) + "\n")
    print("\n".join(text))


if __name__ == "__main__":
    commands = {"check": check, "run": run, "score": score, "report": report}
    if len(sys.argv) != 3 or sys.argv[1] not in commands:
        sys.exit(__doc__)
    commands[sys.argv[1]](load(sys.argv[2]))
