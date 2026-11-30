"""Regression: a restarted training rank must not outlive its task launcher."""

import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from ci_core.task_cgroup import reclaim_task_cgroup, task_cgroup


class TaskCgroupReclaimTests(unittest.TestCase):
    def test_container_root_is_never_a_task_boundary(self):
        with patch(
            "pathlib.Path.read_text",
            return_value="7:freezer:/docker/" + "a" * 64 + "\n",
        ):
            self.assertIsNone(task_cgroup(123456))

    def test_reclaim_includes_launcher_and_nested_ranks_but_not_other_tasks(self):
        for legacy, has_kill in ((True, False), (False, True), (False, False)):
            for exclusive in (True, False):
                with self.subTest(
                    legacy=legacy, has_kill=has_kill, exclusive=exclusive
                ):
                    with tempfile.TemporaryDirectory() as tmp:
                        root = Path(tmp)
                        group = root / "task"
                        child = group / "ranks"
                        other = root / "other"
                        child.mkdir(parents=True)
                        other.mkdir()
                        (group / "cgroup.procs").write_text("123456\n")
                        (child / "cgroup.procs").write_text("123457\n123458\n")
                        (other / "cgroup.procs").write_text("123459\n")
                        control = group / (
                            "freezer.state" if legacy else "cgroup.freeze"
                        )
                        thawed = "THAWED" if legacy else "0"
                        control.write_text(thawed)
                        (group / "cgroup.events").write_text("frozen 1\n")
                        if has_kill:
                            (group / "cgroup.kill").write_text("0")
                        scope = (group, legacy)
                        opened = Mock(side_effect=lambda pid: pid)
                        send = Mock()

                        def check_devices(members):
                            self.assertEqual(members, {123456, 123457, 123458})
                            return exclusive

                        with (
                            patch(
                                "ci_core.task_cgroup.task_cgroup", return_value=scope
                            ),
                            patch("ci_core.task_cgroup.os.close"),
                        ):
                            result = reclaim_task_cgroup(
                                123457, scope, check_devices, opened, send
                            )
                        self.assertEqual(control.read_text(), thawed)
                        if exclusive:
                            self.assertEqual(result, "TASK_SIGNALED")
                            if not has_kill:
                                self.assertEqual(
                                    {call.args[0] for call in send.call_args_list},
                                    {123456, 123457, 123458},
                                )
                            else:
                                self.assertEqual(
                                    (group / "cgroup.kill").read_text(), "1"
                                )
                        else:
                            self.assertEqual(result, "TASK_DEFERRED")
                            send.assert_not_called()
                            if has_kill:
                                self.assertEqual(
                                    (group / "cgroup.kill").read_text(), "0"
                                )
                        self.assertEqual(
                            (other / "cgroup.procs").read_text(), "123459\n"
                        )
