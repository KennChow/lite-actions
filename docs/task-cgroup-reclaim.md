# Task-scoped NPU reclamation

A Docker root cgroup is **not** a training task. Each independently
preemptible task must put its launcher (including any in-task restart loop)
and all descendants in a dedicated child cgroup before the first fork.

The host-side reclaimer recognizes a child named
`lite-actions-tasks/<32 hex characters>` in the freezer (v1) or unified
(v2) hierarchy. It freezes the group, verifies the entire group's current
NPU usage is within the allocated chips, then stops the group. On v2 it
uses `cgroup.kill` when available; on v1 or older v2 kernels it uses
PID-bound SIGKILL for all group members while frozen. It always thaws the group after the operation. It does not
stop the Docker container. A task spanning unallocated chips is deferred.

## Launch integration

On hosts/containers where the current freezer/unified cgroup has been
explicitly delegated with write access, invoke the training entry point as:

```sh
python3 scripts/task_cgroup_run.py --parent /path/to/current/delegated/cgroup -- \
    bash -lc 'exec torchrun ...'
```

The wrapper moves itself into a unique subgroup before executing the
launcher. The parent must be the current group, not an arbitrary host
group. CGroup v1 only requires the freezer controller for this isolation.
No privileged container or writable host-wide cgroup mount should be
granted just for this purpose; arrange narrowly scoped delegation with
the container operator. A supervisor outside this group can still start a
new task, and must cooperate with the resource scheduler.

Current 153/154 A3 hosts use CGroup v1; observed external tasks are in
Docker-root groups. They require launch integration before task-wide
reclamation is available. Existing host-PID preemption is preserved for
unmanaged tasks during the migration; legacy A5 paths without verified
host PID inventory are unchanged. This is not a complete migration to
task-only reclamation. Do not enable or deploy without checking delegated
cgroups and the intended per-task NPU allocation. Remove empty task
subgroups through the operator's cgroup lifecycle management.

Reclamation still requires a fresh empty NPU process table before launch.
If the bounded reclaim ends with any remaining occupancy, release the
prelaunch lease and requeue via the existing resource retry. After staging,
check all allocated nodes again before dispatching any rank. New occupancy
at that point also requeues after verified lease revocation, rather than
starting training against busy devices. The final probe cannot prevent an
uncoordinated external launcher from racing the subsequent SSH launch.
