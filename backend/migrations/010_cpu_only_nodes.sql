-- CPU-only workers are valid marketplace capacity. A zero VRAM value means
-- no GPU; gpu_model remains NULL for those nodes.
ALTER TABLE compute_nodes ALTER COLUMN gpu_model DROP NOT NULL;
ALTER TABLE compute_nodes DROP CONSTRAINT IF EXISTS compute_nodes_gpu_vram_mb_check;
ALTER TABLE compute_nodes ADD CONSTRAINT compute_nodes_gpu_vram_mb_check CHECK (gpu_vram_mb >= 0);
