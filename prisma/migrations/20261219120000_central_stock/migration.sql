BEGIN;
LOCK TABLE products, inventories, orders, order_items IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
 IF EXISTS (SELECT FROM products p LEFT JOIN
 (SELECT product_id,sum(total_stock) t,sum(reserved_stock) r FROM inventories GROUP BY product_id) i ON p.id=i.product_id
 WHERE p.stock<0 OR p.reserved_stock NOT BETWEEN 0 AND p.stock OR p.available_stock<>p.stock-p.reserved_stock
 OR (i.t IS NOT NULL AND (i.t<>p.stock OR i.r<>p.reserved_stock)))
 OR EXISTS (SELECT FROM inventories WHERE available_stock<>total_stock-reserved_stock)
 THEN RAISE EXCEPTION 'Reconcile conflicting stock before migration'; END IF;
END $$;
INSERT INTO inventories(id,product_id,total_stock,reserved_stock,available_stock,updated_at)
SELECT gen_random_uuid()::text,id,stock,reserved_stock,available_stock,now() FROM products p
WHERE NOT EXISTS (SELECT FROM inventories WHERE product_id=p.id);
ALTER TABLE inventories ADD CONSTRAINT valid_balance CHECK(reserved_stock BETWEEN 0 AND total_stock);
ALTER TABLE inventories DROP COLUMN available_stock;
ALTER TABLE products DROP COLUMN stock,DROP COLUMN reserved_stock,DROP COLUMN available_stock;
CREATE TYPE "PurchaseType" AS ENUM ('PURCHASE','PURCHASE_RETURN');
CREATE TABLE "PurchaseHistory" (
 id text PRIMARY KEY, "productId" text NOT NULL REFERENCES products(id) ON UPDATE CASCADE,
 "inventoryId" text NOT NULL REFERENCES inventories(id) ON UPDATE CASCADE,
 quantity integer NOT NULL CHECK(quantity>0), type "PurchaseType" NOT NULL,
 "previousStock" int NOT NULL,"newStock" int NOT NULL,reason text,"createdBy" text NOT NULL,
 "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX "PurchaseHistory_createdAt_idx" ON "PurchaseHistory"("createdAt");

-- Existing active regular orders must already be covered by reserved units.
DO $$ BEGIN
 IF EXISTS (SELECT product_id FROM (
 SELECT product_id,reserved_stock AS qty FROM inventories UNION ALL
 SELECT product_id,-quantity FROM order_items JOIN orders ON orders.id=order_id
 WHERE order_type='REGULAR' AND order_status IN ('PENDING','PROCESSING')
 ) b GROUP BY product_id HAVING sum(qty)<0)
 THEN RAISE EXCEPTION 'Reconcile active orders with reserved units first'; END IF;
END $$;

CREATE FUNCTION move_units(pid text, units integer, action text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE r record; n integer;
BEGIN
 IF units<=0 THEN RAISE EXCEPTION 'Invalid quantity'; END IF;
 FOR r IN SELECT * FROM inventories WHERE product_id=pid ORDER BY id FOR UPDATE LOOP
 n:=least(units, CASE WHEN action IN ('reserve','replace') THEN r.total_stock-r.reserved_stock ELSE r.reserved_stock END);
 IF n>0 THEN
 UPDATE inventories SET
 total_stock=total_stock-CASE WHEN action IN ('ship','replace') THEN n ELSE 0 END,
 reserved_stock=reserved_stock+CASE WHEN action='reserve' THEN n WHEN action='replace' THEN 0 ELSE -n END,
 updated_at=now() WHERE id=r.id;
 units:=units-n;
 END IF;
 EXIT WHEN units=0;
 END LOOP;
 IF units<>0 THEN RAISE EXCEPTION 'Insufficient inventory for %',action; END IF;
END $$;
CREATE FUNCTION allocate_item() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE o record;
BEGIN
 SELECT * INTO STRICT o FROM orders WHERE id=NEW.order_id FOR UPDATE;
 IF o.order_type='REPLACEMENT' THEN PERFORM move_units(NEW.product_id,NEW.quantity,'replace');
 ELSIF o.order_status IN ('PENDING','PROCESSING') THEN PERFORM move_units(NEW.product_id,NEW.quantity,'reserve');
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER allocate_item AFTER INSERT ON order_items FOR EACH ROW EXECUTE FUNCTION allocate_item();
CREATE FUNCTION settle_order() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE i record;
BEGIN
 IF OLD.order_type='REPLACEMENT' OR OLD.order_status=NEW.order_status THEN RETURN NEW; END IF;
 IF OLD.order_status IN ('PENDING','PROCESSING') THEN
 IF NEW.order_status IN ('PENDING','PROCESSING') THEN RETURN NEW; END IF;
 FOR i IN SELECT * FROM order_items WHERE order_id=OLD.id ORDER BY product_id LOOP
 PERFORM move_units(i.product_id,i.quantity,CASE WHEN NEW.order_status IN ('CANCELLED','REFUNDED') THEN 'release' ELSE 'ship' END);
 END LOOP;
 ELSIF NOT (OLD.order_status='SHIPPED' AND NEW.order_status IN ('DELIVERED','REFUNDED') OR OLD.order_status='DELIVERED' AND NEW.order_status='REFUNDED') THEN
 RAISE EXCEPTION 'Invalid order transition';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER settle_order AFTER UPDATE OF order_status ON orders FOR EACH ROW EXECUTE FUNCTION settle_order();
COMMIT;
