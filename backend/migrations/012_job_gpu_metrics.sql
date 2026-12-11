ALTER TABLE reservations ADD COLUMN reserved_gpu_model text;
ALTER TABLE jobs ADD COLUMN gpu_peak_memory_mib integer CHECK (gpu_peak_memory_mib >= 0);
