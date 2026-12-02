"""Runs one long task at a time: a script from scripts/, or a Python task, with its output kept for the UI."""
import asyncio
import json
import os
import re
import signal
import time
import uuid
from datetime import datetime
from pathlib import Path

from . import profiles

ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")


class Job:
    def __init__(self, profile: str, action: str, title: str):
        self.id = uuid.uuid4().hex[:12]
        self.profile = profile
        self.action = action
        self.title = title
        self.status = "running"  # running, ok, failed, cancelled
        self.lines: list[str] = []
        self.started = time.time()
        self.ended = None
        self.command = ""
        self._proc = None
        self._secrets: list[str] = []
        self._cancel = False
        self._log = None
        self._base = None  # log path without extension; .log has the output, .json the details

    def save_meta(self):
        if not self._base:
            return
        meta = {"id": self.id, "action": self.action, "title": self.title, "command": self.command,
                "status": self.status, "started": self.started, "ended": self.ended}
        tmp = Path(f"{self._base}.json.part")
        tmp.write_text(json.dumps(meta))
        tmp.replace(f"{self._base}.json")

    def mask(self, s: str) -> str:
        for sec in self._secrets:
            if sec:
                s = s.replace(sec, "****")
        return s

    def add(self, line: str):
        line = self.mask(ANSI.sub("", line.rstrip("\n")))
        self.lines.append(line)
        if self._log:
            self._log.write(line + "\n")
            self._log.flush()

    def view(self, start: int = 0):
        return {"id": self.id, "action": self.action, "title": self.title, "status": self.status,
                "command": self.command, "started": self.started, "ended": self.ended,
                "lines": self.lines[start:], "next": len(self.lines)}


class Runner:
    def __init__(self):
        self.jobs: dict[str, Job] = {}
        self.current: Job | None = None
        self.last: dict[tuple, str] = {}  # (profile, action) -> job id

    def busy(self):
        return self.current is not None and self.current.status == "running"

    def _new(self, profile, action, title, secrets):
        if self.busy():
            raise RuntimeError(f"'{self.current.title}' is still running. Wait for it or cancel it")
        job = Job(profile, action, title)
        job._secrets = [s for s in secrets if s and len(s) >= 4]
        logs = profiles.folder(profile) / "logs"
        logs.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        job._base = logs / f"{stamp}-{action.replace('.', '_')}-{job.id[:6]}"
        job._log = open(f"{job._base}.log", "w")
        self.jobs[job.id] = job
        self.current = job
        self.last[(profile, action)] = job.id
        # Keep the last 50 jobs.
        for old in list(self.jobs)[:-50]:
            self.jobs.pop(old, None)
        return job

    def _finish(self, job, ok):
        if job.status == "running":
            job.status = "cancelled" if job._cancel else ("ok" if ok else "failed")
        job.ended = time.time()
        job.add(f"--- {job.status} after {int(job.ended - job.started)} s")
        if job._log:
            job._log.close()
            job._log = None
        job.save_meta()

    def start_script(self, profile, action, title, argv, env_extra, secrets, display):
        job = self._new(profile, action, title, secrets)
        job.command = display
        job.save_meta()
        asyncio.get_running_loop().create_task(self._run_script(job, argv, env_extra))
        return job

    async def _run_script(self, job, argv, env_extra):
        env = {k: v for k, v in os.environ.items() if not k.startswith(("SSH_PASS", "VMS_SECRET", "K8SM_"))}
        env.update(env_extra)
        job.add(f"$ {job.command}")
        ok = False
        try:
            job._proc = await asyncio.create_subprocess_exec(
                *argv, cwd=str(profiles.SCRIPTS), env=env, stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT, start_new_session=True)
            while True:
                raw = await job._proc.stdout.readline()
                if not raw:
                    break
                job.add(raw.decode("utf-8", "replace"))
            rc = await job._proc.wait()
            ok = rc == 0
        except Exception as e:  # noqa: BLE001 - shown to the user
            job.add(f"ERROR: {e}")
        finally:
            self._finish(job, ok)

    def start_task(self, profile, action, title, coro_factory, secrets=()):
        """coro_factory(job) is an async function that reports with job.add() and raises on failure."""
        job = self._new(profile, action, title, secrets)
        job.command = title
        job.save_meta()

        async def run():
            ok = False
            try:
                await coro_factory(job)
                ok = True
            except asyncio.CancelledError:
                job._cancel = True
            except Exception as e:  # noqa: BLE001 - shown to the user
                job.add(f"ERROR: {e}")
            finally:
                self._finish(job, ok)

        job._task = asyncio.get_running_loop().create_task(run())
        return job

    async def cancel(self, job_id):
        job = self.jobs.get(job_id)
        if not job or job.status != "running":
            return
        job._cancel = True
        job.add("--- cancelling")
        if job._proc:
            # INT first: the scripts clean up on it, like Ctrl-C. Then stop anything left in the group,
            # such as a background child that keeps the output open.
            for sig, wait in ((signal.SIGINT, 10), (signal.SIGTERM, 5), (signal.SIGKILL, 0)):
                try:
                    os.killpg(job._proc.pid, sig)
                except ProcessLookupError:
                    return
                for _ in range(wait * 10):
                    if job.status != "running":
                        return
                    await asyncio.sleep(0.1)
        elif getattr(job, "_task", None):
            job._task.cancel()


runner = Runner()


# ---------- the execution log (Log tab)

LOG_NAME = re.compile(r"^[A-Za-z0-9._-]+\.log$")
STATUS_LINE = re.compile(r"^--- (ok|failed|cancelled) after ")


def record(profile, action, title, command, lines, ok=True, secrets=()):
    """Saves a short execution that did not run as a job, such as an upload or a shell command."""
    job = Job(profile, action, title)
    job._secrets = [s for s in secrets if s and len(s) >= 4]
    logs = profiles.folder(profile) / "logs"
    logs.mkdir(parents=True, exist_ok=True)
    job._base = logs / f"{datetime.now().strftime('%Y%m%d-%H%M%S')}-{action.replace('.', '_')}-{job.id[:6]}"
    job.command = command
    with open(f"{job._base}.log", "w") as f:
        job._log = f
        job.add(f"$ {command}")
        for line in lines:
            for part in str(line).splitlines() or [""]:
                job.add(part)
        job.status = "ok" if ok else "failed"
        job.ended = time.time()
        job.add(f"--- {job.status} after {int(job.ended - job.started)} s")
    job._log = None
    job.save_meta()


def _meta(path, running_ids):
    meta = {}
    j = Path(str(path)[:-4] + ".json")
    if j.is_file():
        try:
            meta = json.loads(j.read_text())
        except ValueError:
            meta = {}
    if not meta:  # logs written before details were saved
        parts = path.stem.split("-", 2)
        meta = {"action": parts[2] if len(parts) > 2 else path.stem, "title": parts[2] if len(parts) > 2 else path.stem,
                "started": path.stat().st_mtime, "status": ""}
    if meta.get("status") in ("", "running") and meta.get("id") not in running_ids:
        last = ""
        with open(path, "rb") as f:
            f.seek(max(0, path.stat().st_size - 300))
            tail = f.read().decode("utf-8", "replace").splitlines()
            last = tail[-1] if tail else ""
        m = STATUS_LINE.match(last)
        meta["status"] = m.group(1) if m else "interrupted"
    meta["file"] = path.name
    meta["size"] = path.stat().st_size
    return meta


def list_logs(profile, running_ids, limit=500):
    logs = profiles.folder(profile) / "logs"
    if not logs.is_dir():
        return []
    files = sorted(logs.glob("*.log"), key=lambda f: f.stat().st_mtime, reverse=True)[:limit]
    out = []
    for f in files:
        m = _meta(f, running_ids)
        with open(f, "rb") as fh:
            fh.seek(max(0, f.stat().st_size - 400))
            tail = [x for x in fh.read().decode("utf-8", "replace").splitlines() if x.strip() and not x.startswith("--- ")]
        m["preview"] = tail[-1].strip()[:160] if tail else ""
        out.append(m)
    return out


def read_log(profile, name, running_ids, start=0):
    if not LOG_NAME.match(name):
        raise ValueError("bad log name")
    path = profiles.folder(profile) / "logs" / name
    if not path.is_file():
        raise FileNotFoundError(name)
    lines = path.read_text(errors="replace").splitlines()
    meta = _meta(path, running_ids)
    meta["lines"] = lines[start:]
    meta["next"] = len(lines)
    return meta
