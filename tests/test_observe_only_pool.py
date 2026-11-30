"""ST: observe_only pools are ignored by scheduler, pools_sync, and idle_probe."""

import hashlib
import json
import unittest

from ci_core import config, idle_probe, pools_sync, scheduler


def _observe_only_pools():
    return {
        "a5-private-blue": {
            "owner": "blue",
            "type": "ascend-a5",
            "enabled": False,
            "observe_only": True,
            "visibility": "authenticated",
            "process_indexing": "card",
            "qrun_policy": {
                "day_timeout_min": 30,
                "night_timeout_min": 120,
                "night_start_hour": 22,
                "night_end_hour": 8,
            },
            "nodes": [
                {
                    "host_id": "123.60.114.238:10291",
                    "ssh": "a5-291",
                    "host_ssh": "a5-291",
                    "node_ip": "176.176.3.91",
                    "network_interface": "enp34s0f1",
                    "device_ids": [0, 1, 2, 3, 4, 5, 6, 7],
                    "allocation_groups": [
                        {"devices": [0, 1, 2, 3, 4, 5, 6, 7], "verified": False}
                    ],
                    "machine_fingerprint": "a" * 64,
                }
            ],
        }
    }


class TestObserveOnlyPool(unittest.TestCase):
    def test_observe_only_pool_is_skipped_by_scheduler_sync_and_probe(self):
        workers = {"blue": {"enabled": True}}
        pools = _observe_only_pools()
        pools["a5-private-blue"]["qrun_only"] = True
        pools["a5-private-blue"]["nodes"][0]["qrun_only"] = False
        config.validate_pools(pools, workers)

        bad_pool = _observe_only_pools()
        bad_pool["a5-private-blue"]["qrun_only"] = "yes"
        with self.assertRaisesRegex(ValueError, "qrun_only"):
            config.validate_pools(bad_pool, workers)

        bad_node = _observe_only_pools()
        bad_node["a5-private-blue"]["nodes"][0]["qrun_only"] = 0
        with self.assertRaisesRegex(ValueError, "node qrun_only"):
            config.validate_pools(bad_node, workers)

        case = {
            "pool": "a5-private-blue",
            "resources": {"nodes": 1, "devices_per_node": 8},
        }
        self.assertEqual(scheduler.candidates(case, pools), [])
        self.assertEqual(scheduler.candidates(case, pools, include_paused=True), [])

        called = []

        def fail_if_executed(*_args, **_kwargs):
            called.append(_args)
            raise AssertionError("observe_only node must not be probed over SSH")

        results, _ts, health = idle_probe.observe_health(
            "blue", pools, {}, execute=fail_if_executed
        )
        self.assertEqual(called, [])
        self.assertEqual(results, {})
        self.assertEqual(health, {})

        raw = json.dumps(pools, ensure_ascii=False, separators=(",", ":"))
        sha = hashlib.sha256(raw.encode()).hexdigest()
        envelope = {
            "revision": 2,
            "sha256": sha,
            "config": pools,
            "config_json": raw,
        }
        verified = pools_sync.verify(
            "blue", workers, {}, envelope, {"revision": 2, "sha256": sha}
        )
        self.assertNotIn("unavailable_nodes", verified)


if __name__ == "__main__":
    unittest.main()
