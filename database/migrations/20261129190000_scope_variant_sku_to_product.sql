SET @sql = (
  SELECT IF(
    EXISTS (
      SELECT 1 FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'product_variants'
        AND INDEX_NAME = 'uq_variants_sku'
    ),
    'ALTER TABLE product_variants DROP INDEX uq_variants_sku',
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @sql = (
  SELECT IF(
    EXISTS (
      SELECT 1 FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'product_variants'
        AND INDEX_NAME = 'uq_variants_product_sku'
    ),
    'SELECT 1',
    'ALTER TABLE product_variants ADD UNIQUE KEY uq_variants_product_sku (product_id, sku)'
  )
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
