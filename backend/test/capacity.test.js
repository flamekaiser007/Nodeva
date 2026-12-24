import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rentableResources } from '../src/marketplace/capacity.js';
import { feasible } from '../src/marketplace/scheduler.js';

const listing = { cpu_cores: 8, ram_mb: 8192, gpu_model: 'declared GPU', gpu_vram_mb: 8192 };
const heartbeat = { job_capacity: { cpu_cores: 4, ram_mb: 7168 }, gpu: null };

test('the reserve applies to physical RAM and Docker can impose a lower ceiling', () => {
  const node = { ...listing, reserved_ram_mb: 3072 };
  const hb = { ...heartbeat, ram_mb: 8192 };
  assert.equal(rentableResources(node, hb).ram_mb, 5120);
  assert.equal(rentableResources(node, { ...hb, job_capacity: { ram_mb: 3916 } }).ram_mb, 3916);
  assert.equal(rentableResources(node, heartbeat).ram_mb, 0);
  assert.equal(rentableResources(node, { ...hb, ram_mb: 2048 }).ram_mb, 0);
});

test('a previously enrolled 8 GB node matches its live container limits', () => {
  const node = { ...rentableResources(listing, heartbeat), status: 'online', availability: [{ start: 10, end: 20 }] };
  const query = { starts_at: 10, ends_at: 20, min_cpu_cores: 4, min_ram_mb: 7168, min_vram_mb: 0 };
  assert.equal(feasible(node, query), true);
  assert.equal(feasible(node, { ...query, min_ram_mb: 8192 }), false);
  assert.equal(feasible(node, { ...query, min_vram_mb: 1 }), false);
  assert.equal(node.gpu_model, null);
});

test('a GPU offer respects available VRAM and the provider’s configured limits', () => {
  const hb = { ...heartbeat, gpu: { model: 'RTX', vram_free_mb: 6123 } };
  const resources = rentableResources({ ...listing, ram_mb: 2048 }, hb);
  assert.equal(resources.ram_mb, 2048);
  assert.equal(resources.gpu_vram_mb, 6123);
  assert.equal(resources.gpu_available, true);
  assert.equal(rentableResources({ ...listing, gpu_model: null }, hb).gpu_available, false);
});

test('disconnected, old and Docker-unavailable workers offer zero RAM', () => {
  for (const hb of [null, { ram_mb: 8192 }, { job_capacity: { ram_mb: 0, cpu_cores: 0 } }]) {
    assert.equal(rentableResources(listing, hb).ram_mb, 0);
  }
});
