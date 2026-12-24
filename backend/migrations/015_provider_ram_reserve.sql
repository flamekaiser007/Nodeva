ALTER TABLE compute_nodes ADD COLUMN reserved_ram_mb INTEGER
    CHECK (reserved_ram_mb >= 1024);
