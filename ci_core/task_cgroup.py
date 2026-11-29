"""Reclaim an explicitly isolated training task, never its container root."""

import os
import re
import time
from pathlib import Path


def task_cgroup(pid):
    """Resolve the task boundary from the host's freezer/unified hierarchy."""
    try:
        lines = Path(f"/proc/{pid}/cgroup").read_text().splitlines()
    except (FileNotFoundError, ProcessLookupError):
        return None
    for line in lines:
        _, controllers, path = line.split(":", 2)
        if controllers and "freezer" not in controllers.split(","):
            continue
        match = re.fullmatch(
            r"(/(?:[^/]+/)*lite-actions-tasks/[a-f0-9]{32})(?:/[^/]+)*", path
        )
        if not match:
            continue
        root = Path("/sys/fs/cgroup/freezer" if controllers else "/sys/fs/cgroup")
        group = root / match[1].lstrip("/")
        if group.resolve() != group or not group.is_dir():
            raise RuntimeError("task cgroup is unavailable")
        return group, bool(controllers)
    return None


def reclaim_task_cgroup(pid, scope, check_devices, open_pidfd, send_pidfd):
    """Freeze the task, verify the whole group's allocation, and stop it.

    check_devices returns every host NPU process row, not just selected cards.
    No task is killed if another member occupies an unallocated device.
    """
    group, legacy = scope
    control = group / ("freezer.state" if legacy else "cgroup.freeze")
    frozen = "FROZEN" if legacy else "1"
    thawed = "THAWED" if legacy else "0"
    identity = group.stat().st_ino

    # Refuse a group that includes the reclaimer or PID 1.
    def members():
        return {
            int(line)
            for p in group.rglob("cgroup.procs")
            for line in p.read_text().splitlines()
            if line.isdecimal()
        }

    initial = members()
    if pid not in initial or 1 in initial or os.getpid() in initial:
        return "TASK_DEFERRED"
    if control.read_text().strip() != thawed:
        return "TASK_DEFERRED"
    fds = []
    control.write_text(frozen)
    try:
        deadline = time.monotonic() + 5
        while True:
            ready = (
                control.read_text().strip() == frozen
                if legacy
                else "frozen 1" in (group / "cgroup.events").read_text().splitlines()
            )
            if ready:
                break
            if time.monotonic() >= deadline:
                return "TASK_DEFERRED"
            time.sleep(0.1)
        current = members()
        if (
            pid not in current
            or 1 in current
            or os.getpid() in current
            or group.stat().st_ino != identity
            or task_cgroup(pid) != scope
            or not check_devices(current)
        ):
            return "TASK_DEFERRED"
        # cgroup v1 lacks cgroup.kill; freezing prevents launcher forks while
        # opening PID handles for every member, including non-NPU launchers.
        if legacy or not (group / "cgroup.kill").exists():
            for member in sorted(current):
                try:
                    fd = open_pidfd(member)
                except ProcessLookupError:
                    continue
                fds.append(fd)
                # The numeric PID may have been reused before pidfd_open.
                # Check membership while the identity-bound handle is held.
                if task_cgroup(member) != scope:
                    return "TASK_DEFERRED"
            if members() - current or group.stat().st_ino != identity:
                return "TASK_DEFERRED"
            for fd in fds:
                try:
                    send_pidfd(fd)
                except ProcessLookupError:
                    pass
        else:
            if members() - current or group.stat().st_ino != identity:
                return "TASK_DEFERRED"
            (group / "cgroup.kill").write_text("1")
        return "TASK_SIGNALED"
    finally:
        for fd in fds:
            os.close(fd)
        if group.exists() and group.stat().st_ino == identity:
            control.write_text(thawed)
