import {beforeAll, expect, test} from "vitest";
import type {ClusterPreview, ClusterSync, Timeline} from "../src/types/api";
import {hmac, sha256} from "../src/utils/crypto";
import {bindings, db, migrate, request, sessionCookie, signIn} from "./db";

const hostToken = "test-host-reporter-token-123456";
const yellowToken = "test-yellow-worker-key";
const config = {...bindings};
const host = "198.51.100.91:10291";
const now = Math.floor(Date.now() / 1000);

const poolsConfig = {
  shared_pool: {
    owner: "yellow",
    type: "ascend-a5",
    enabled: true,
    process_indexing: "card",
    nodes: [{
      host_id: "198.51.100.10:22",
      ssh: "198.51.100.10:22",
      node_ip: "176.176.1.10",
      network_interface: "enp34s0f1",
      machine_fingerprint: "1".repeat(64),
      device_ids: [0, 1, 2, 3, 4, 5, 6, 7],
      allocation_groups: [{devices: [0, 1, 2, 3, 4, 5, 6, 7], verified: true}],
    }],
  },
  private_obs_pool: {
    owner: "yellow",
    type: "ascend-a5",
    enabled: false,
    observe_only: true,
    visibility: "authenticated",
    process_indexing: "card",
    qrun_policy: {day_timeout_min: 30, night_timeout_min: 120, night_start_hour: 22, night_end_hour: 8},
    nodes: [{
      host_id: host,
      ssh: host,
      node_ip: "176.176.3.91",
      network_interface: "enp34s0f1",
      machine_fingerprint: "2".repeat(64),
      device_ids: [0, 1, 2, 3, 4, 5, 6, 7],
      allocation_groups: [{devices: [0, 1, 2, 3, 4, 5, 6, 7], verified: false}],
    }],
  },
};

beforeAll(async () => {
  await migrate();
  config.HOST_REPORTER_KEY_HASH = await hmac(bindings.KEY_PEPPER!, hostToken);
  config.WORKER_YELLOW_KEY_HASH = await hmac(bindings.KEY_PEPPER!, yellowToken);
  const raw = JSON.stringify(poolsConfig);
  await db.prepare("INSERT INTO pools_configs VALUES(1,?,?, '{}','bootstrap',1,NULL)").bind(await sha256(raw), raw).run();
  await db.prepare(`INSERT INTO workers(worker_id,instance_id,applied_rev,code_sha,health_ok,active_count,queued_count,last_heartbeat_at,last_egress_used,updated_at)
    VALUES('yellow','abcd1234',1,'1234567890abcdef',1,0,0,?,0,?)`).bind(now, now).run();
});

test("authenticated visibility hides observe-only pool from public endpoints and requires host token", async () => {
  const pubCluster = await (await request("/public/cluster", {now}, config)).json<{config: Record<string, unknown>}>();
  const pubTimeline = await (await request("/public/timeline?history_hours=72", {now}, config)).json<Timeline>();
  expect(Object.keys(pubCluster.config)).toEqual(["shared_pool"]);
  expect(pubTimeline.workers.find(w => w.worker_id === "yellow")?.pools.map(p => p.pool_name)).toEqual(["shared_pool"]);

  const unauthHb = await request("/host/heartbeat", {
    data: {pool: "private_obs_pool", host_id: host, samples: [{ts: now - 5, cards: [{d: 0, st: "idle"}]}]},
    now,
  }, config);
  expect(unauthHb.status).toBe(401);

  const nonObsHb = await request("/host/heartbeat", {
    data: {pool: "shared_pool", host_id: "198.51.100.10:22", samples: [{ts: now - 5, cards: [{d: 0, st: "idle"}]}]},
    headers: {Authorization: `Bearer ${hostToken}`},
    now,
  }, config);
  expect(nonObsHb.status).toBe(403);
});

test("host heartbeat attributes mixed-user cards, protects from worker clobber, and updates qrun policy", async () => {
  const cookie = sessionCookie(await signIn("super", "test-super-secret"));
  const hb = (samples: unknown[], qrunRuntime?: unknown) => request("/host/heartbeat", {
    data: {pool: "private_obs_pool", host_id: host, samples, ...(qrunRuntime ? {qrun_runtime: qrunRuntime} : {})},
    headers: {Authorization: `Bearer ${hostToken}`},
    now,
  }, config);

  // Sample 1: userA occupies 4 cards, userB occupies 2 cards -> dominant occupant is userA (4 cards)
  const r1 = await hb([{
    ts: now - 40,
    cards: [
      {d: 0, st: "busy", occupants: [{u: "userA", c: "root-workspace", p: "python3", m: 300}]},
      {d: 1, st: "busy", occupants: [{u: "userA", c: "root-workspace", p: "python3", m: 300}]},
      {d: 2, st: "busy", occupants: [{u: "userA", c: "root-workspace", p: "python3", m: 300}]},
      {d: 3, st: "busy", occupants: [{u: "userA", c: "root-workspace", p: "python3", m: 300}]},
      {d: 4, st: "busy", occupants: [{u: "userB", c: "c_userB", p: "vllm", m: 12000}]},
      {d: 5, st: "busy", occupants: [{u: "userB", c: "c_userB", p: "vllm", m: 12000}]},
      {d: 6, st: "idle"},
      {d: 7, st: "idle"},
    ],
  }, {
    ts: now - 10,
    cards: [
      {d: 0, st: "idle"}, {d: 1, st: "idle"}, {d: 2, st: "idle"}, {d: 3, st: "idle"},
      {d: 4, st: "busy", occupants: [{u: "userB", c: "c_userB", p: "vllm", m: 12000}]},
      {d: 5, st: "busy", occupants: [{u: "userB", c: "c_userB", p: "vllm", m: 12000}]},
      {d: 6, st: "idle"}, {d: 7, st: "idle"},
    ],
  }], {
    effective_timeout_sec: 1800,
    applied_policy: {day_timeout_min: 30, night_timeout_min: 120, night_start_hour: 22, night_end_hour: 8},
  });
  expect(r1.status).toBe(200);
  expect(await r1.json()).toMatchObject({ok: true, qrun_policy: {day_timeout_min: 30, night_timeout_min: 120}});

  // CI worker IP event targeting observe-only pool must be ignored rather than wiping attribution.
  const workerEv = await request("/worker/events", {
    data: {w: "yellow", i: "abcd1234", ev: [
      {s: 1, t: "IP", ts: now - 5, pool: "private_obs_pool", h: host, d: [0, 1, 2, 3, 4, 5, 6, 7], st: "idle", v: 0, mc: 0, lo: now - 5, pr: 1},
    ]},
    headers: {Authorization: `Bearer ${yellowToken}`},
    now,
  }, config);
  expect(workerEv.status).toBe(200);

  const adminTimeline = await (await request("/admin/timeline?history_hours=72", {cookie, now}, config)).json<Timeline>();
  const yellowPool = adminTimeline.workers.find(w => w.worker_id === "yellow")?.pools.find(p => p.pool_name === "private_obs_pool");
  expect(yellowPool?.observe_only).toBe(true);
  const group = yellowPool?.nodes[0]?.device_groups[0];
  expect(group?.occupants).toEqual([{username: "userB", container_name: "c_userB", cards: [4, 5]}]);
  expect(group?.cards?.filter(c => c.state === "busy").map(c => c.device_id)).toEqual([4, 5]);
  expect(group?.occupancy_blocks).toHaveLength(2);
  expect(group?.occupancy_blocks?.[0]).toMatchObject({
    started_at: now - 40,
    ended_at: now - 10,
    occupants: [
      {username: "userA", container_name: "root-workspace", cards: [0, 1, 2, 3]},
      {username: "userB", container_name: "c_userB", cards: [4, 5]},
    ],
  });
  expect(group?.occupancy_blocks?.[1]).toMatchObject({
    started_at: now - 10,
    ended_at: null,
    occupants: [{username: "userB", container_name: "c_userB", cards: [4, 5]}],
  });

  // Admin updates node qrun_policy -> no SYNC_CONFIG command queued for yellow CI worker, and heartbeat gets new policy.
  const op = {op: "SET_QRUN_POLICY", scope: "node", pool: "private_obs_pool", host_id: host, qrun_policy: {
    day_timeout_min: 1, night_timeout_min: 60, night_start_hour: 22, night_end_hour: 8,
  }};
  const preview = await (await request("/admin/cluster/preview", {cookie, data: {base_revision: 1, operation: op}, now}, config)).json<ClusterPreview>();
  const sync = await (await request("/admin/cluster/publish", {
    cookie, data: {base_revision: 1, operation: op, preview_hash: preview.preview_hash}, now,
  }, config)).json<ClusterSync>();
  expect(sync.revision).toBe(2);
  expect(sync.command_ids).toEqual([]);

  const r2 = await hb([{ts: now, cards: [{d: 4, st: "busy", occupants: [{u: "userB", c: "c_userB"}]}]}]);
  expect(await r2.json()).toMatchObject({
    ok: true,
    qrun_policy: {day_timeout_min: 1, night_timeout_min: 60, night_start_hour: 22, night_end_hour: 8},
    qrun_only: true,
  });
});

test("regular admin can toggle qrun_only on observe-only pool/node with audit log and heartbeat sync", async () => {
  const superCookie = sessionCookie(await signIn("super", "test-super-secret"));
  const createUserRes = await request("/admin/users", {
    cookie: superCookie,
    data: {username: "ops-qrun"},
    now,
  }, config);
  expect(createUserRes.status).toBe(201);
  const created = await createUserRes.json<{username: string; secret_once: string}>();
  const adminCookie = sessionCookie(await signIn(created.username, created.secret_once));

  const clusterBefore = await (await request("/admin/cluster", {cookie: adminCookie, now}, config)).json<{
    revision: number;
    config: Record<string, {qrun_only?: boolean; nodes: Array<{host_id: string; qrun_only?: boolean | null; qrun_runtime?: {qrun_only?: boolean | null}}>}>;
  }>();
  const baseRevision = clusterBefore.revision;
  expect(clusterBefore.config.private_obs_pool.qrun_only).toBe(true);

  // Non-observe-only pool rejects SET_QRUN_ONLY with 403.
  const badRes = await request("/admin/cluster/preview", {
    cookie: adminCookie,
    data: {
      base_revision: baseRevision,
      operation: {op: "SET_QRUN_ONLY", scope: "pool", pool: "shared_pool", qrun_only: false},
    },
    now,
  }, config);
  expect(badRes.status).toBe(403);

  // Pause qrun_only at node scope as regular admin.
  const nodePauseOp = {op: "SET_QRUN_ONLY", scope: "node", pool: "private_obs_pool", host_id: host, qrun_only: false};
  const preview1 = await (await request("/admin/cluster/preview", {
    cookie: adminCookie,
    data: {base_revision: baseRevision, operation: nodePauseOp},
    now,
  }, config)).json<ClusterPreview>();
  const sync1 = await (await request("/admin/cluster/publish", {
    cookie: adminCookie,
    data: {base_revision: baseRevision, operation: nodePauseOp, preview_hash: preview1.preview_hash},
    now,
  }, config)).json<ClusterSync>();
  expect(sync1.revision).toBe(baseRevision + 1);
  expect(sync1.command_ids).toEqual([]);

  // Heartbeat receives qrun_only: false and persists qrun_runtime.qrun_only = false.
  const hbPaused = await request("/host/heartbeat", {
    data: {
      pool: "private_obs_pool",
      host_id: host,
      samples: [{ts: now + 10, cards: [{d: 0, st: "idle"}]}],
      qrun_runtime: {effective_timeout_sec: 1800, qrun_only: false},
    },
    headers: {Authorization: `Bearer ${hostToken}`},
    now: now + 10,
  }, config);
  expect(hbPaused.status).toBe(200);
  expect(await hbPaused.json()).toMatchObject({ok: true, qrun_only: false});

  const clusterAfterPause = await (await request("/admin/cluster", {cookie: adminCookie, now: now + 10}, config)).json<{
    config: Record<string, {qrun_only?: boolean; nodes: Array<{host_id: string; qrun_only?: boolean | null; qrun_runtime?: {qrun_only?: boolean | null}}>}>;
    history: Array<{revision: number; created_by: string; operation?: {op: string; pool: string; scope?: string; host_id?: string; qrun_only?: boolean}}>;
  }>();
  const pausedNode = clusterAfterPause.config.private_obs_pool.nodes.find(item => item.host_id === host);
  expect(pausedNode?.qrun_only).toBe(false);
  expect(pausedNode?.qrun_runtime?.qrun_only).toBe(false);
  expect(clusterAfterPause.history[0]).toMatchObject({
    revision: sync1.revision,
    created_by: "ops-qrun",
    operation: {op: "SET_QRUN_ONLY", pool: "private_obs_pool", scope: "node", host_id: host, qrun_only: false},
  });

  // Audit log records actor, action, target, and operation summary.
  const audits = await (await request("/admin/audits?limit=10", {cookie: adminCookie, now: now + 10}, config)).json<{
    records: Array<{actor_username: string; action: string; target_type: string; target_id: string; summary: {operation?: unknown}}>;
  }>();
  expect(audits.records[0]).toMatchObject({
    actor_username: "ops-qrun",
    action: "PUBLISH_CLUSTER",
    target_type: "configuration",
    target_id: String(sync1.revision),
    summary: {
      operation: {op: "SET_QRUN_ONLY", pool: "private_obs_pool", scope: "node", host_id: host, qrun_only: false},
    },
  });

  // Pool-level resume clears node override and returns qrun_only: true on heartbeat.
  const poolResumeOp = {op: "SET_QRUN_ONLY", scope: "pool", pool: "private_obs_pool", qrun_only: true};
  const preview2 = await (await request("/admin/cluster/preview", {
    cookie: adminCookie,
    data: {base_revision: sync1.revision, operation: poolResumeOp},
    now: now + 20,
  }, config)).json<ClusterPreview>();
  const sync2 = await (await request("/admin/cluster/publish", {
    cookie: adminCookie,
    data: {base_revision: sync1.revision, operation: poolResumeOp, preview_hash: preview2.preview_hash},
    now: now + 20,
  }, config)).json<ClusterSync>();
  expect(sync2.revision).toBe(sync1.revision + 1);
  expect(sync2.command_ids).toEqual([]);

  const hbResumed = await request("/host/heartbeat", {
    data: {
      pool: "private_obs_pool",
      host_id: host,
      samples: [{ts: now + 20, cards: [{d: 0, st: "idle"}]}],
      qrun_runtime: {effective_timeout_sec: 1800, qrun_only: true},
    },
    headers: {Authorization: `Bearer ${hostToken}`},
    now: now + 20,
  }, config);
  expect(await hbResumed.json()).toMatchObject({ok: true, qrun_only: true});

  const clusterAfterResume = await (await request("/admin/cluster", {cookie: adminCookie, now: now + 20}, config)).json<{
    config: Record<string, {qrun_only?: boolean; nodes: Array<{host_id: string; qrun_only?: boolean | null}>}>;
  }>();
  expect(clusterAfterResume.config.private_obs_pool.qrun_only).toBe(true);
  expect(clusterAfterResume.config.private_obs_pool.nodes.find(item => item.host_id === host)?.qrun_only).toBeNull();
});
