#!/usr/bin/env python3
"""Run a launcher and its descendants inside a dedicated delegated cgroup."""

import argparse
import os
import uuid
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--parent", required=True, type=Path)
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    command = args.command
    if command and command[0] == "--":
        command = command[1:]
    if not command:
        parser.error("missing training command")
    parent = args.parent.resolve()
    if str(os.getpid()) not in (parent / "cgroup.procs").read_text().splitlines():
        parser.error("parent must be the launcher's current cgroup")
    if not ((parent / "freezer.state").exists() or (parent / "cgroup.freeze").exists()):
        parser.error("a delegated freezer/unified cgroup is required")
    task = parent / "lite-actions-tasks" / uuid.uuid4().hex
    task.mkdir(parents=True)
    (task / "cgroup.procs").write_text(str(os.getpid()))
    print(f"TASK_CGROUP={task}", flush=True)
    os.execvp(command[0], command)


if __name__ == "__main__":
    main()
