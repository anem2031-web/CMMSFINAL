-- Manual CMMS only. Run in one persistent session, stop on any error.
-- Deploy receipt display changes first. No automatic COMMIT.
USE cmms;
CREATE TABLE cmms.receipt_supplier_audit_20261221 (
 receipt_id INT NOT NULL, receipt_number VARCHAR(50) NOT NULL,
 receipt_item_id INT PRIMARY KEY, lot_id INT NOT NULL UNIQUE, po_item_id INT NOT NULL UNIQUE,
 previous_supplier INT NOT NULL, previous_name VARCHAR(500) NOT NULL,
 supplier_id INT NOT NULL, supplier_name VARCHAR(500) NOT NULL,
 operator_account VARCHAR(255) NOT NULL, corrected_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

START TRANSACTION;
INSERT INTO cmms.receipt_supplier_audit_20261221
(receipt_id,receipt_number,receipt_item_id,lot_id,po_item_id,previous_supplier,previous_name,supplier_id,supplier_name,operator_account)
SELECT r.id,r.receiptNumber,i.id,l.id,p.id,l.catalogSupplierId,p.supplierName,c.id,c.nameAr,CURRENT_USER()
FROM (
SELECT 510120 rid,'RCV-2026-510120' rn,330153 iid,90164 lid,3720171 pid,150003 sid,'فات' old_name,'مؤسسة نوف محمد فايز الشهرى للحوم الطازجه' new_name,23.000 qty,819.95 amount
UNION ALL
SELECT 510120 rid,'RCV-2026-510120' rn,330154 iid,90165 lid,3720172 pid,30047 sid,'فات' old_name,'مؤسسة جميلة ناصر يحي القرادي للحم' new_name,10.000 qty,368.00 amount
UNION ALL
SELECT 510120 rid,'RCV-2026-510120' rn,330155 iid,90166 lid,3720173 pid,30048 sid,'فات' old_name,'شركة أسواق ع. العثيم' new_name,8.000 qty,138.00 amount
UNION ALL
SELECT 570001 rid,'RCV-2026-540163' rn,390002 iid,150002 lid,3750249 pid,150013 sid,'فا' old_name,'مؤسسة إعمار الهرجف للتجارة' new_name,10.000 qty,402.50 amount
UNION ALL
SELECT 570001 rid,'RCV-2026-540163' rn,390003 iid,150003 lid,3750254 pid,30078 sid,'فا' old_name,'شركة أوركيدا أغري للمبيدات الزراعية' new_name,3.000 qty,621.00 amount
UNION ALL
SELECT 600006 rid,'RCV-2026-600006' rn,420026 iid,180026 lid,3750240 pid,30054 sid,'فات' old_name,'مؤسسة الدلتا الخضراء' new_name,1.000 qty,57.50 amount
UNION ALL
SELECT 600006 rid,'RCV-2026-600006' rn,420027 iid,180027 lid,3750245 pid,30054 sid,'فات' old_name,'مؤسسة الدلتا الخضراء' new_name,1.000 qty,57.50 amount
UNION ALL
SELECT 600006 rid,'RCV-2026-600006' rn,420028 iid,180028 lid,3750246 pid,30021 sid,'فات' old_name,'شركة ركن الشرق الأوسط' new_name,3.000 qty,138.00 amount
UNION ALL
SELECT 600006 rid,'RCV-2026-600006' rn,420029 iid,180029 lid,3750248 pid,30014 sid,'فات' old_name,'شركة أعمال التبريد الفنية لمقاولات' new_name,1.000 qty,109.25 amount
UNION ALL
SELECT 600006 rid,'RCV-2026-600006' rn,420030 iid,180030 lid,3750250 pid,150013 sid,'فات' old_name,'مؤسسة إعمار الهرجف للتجارة' new_name,10.000 qty,185.15 amount
UNION ALL
SELECT 600006 rid,'RCV-2026-600006' rn,420031 iid,180031 lid,3750257 pid,30033 sid,'فات' old_name,'شركة سنا للكهرباء والهاتف' new_name,5.000 qty,57.50 amount
UNION ALL
SELECT 600006 rid,'RCV-2026-600006' rn,420032 iid,180032 lid,3750258 pid,30057 sid,'فات' old_name,'شركة مصفوفة التكنولوجيا' new_name,1.000 qty,192.05 amount
UNION ALL
SELECT 630007 rid,'RCV-2026-630007' rn,450023 iid,210023 lid,3750038 pid,180002 sid,'يدو' old_name,'مؤسسة ماجد ذيبان الشمري للمقاولات' new_name,2.000 qty,2760.00 amount
UNION ALL
SELECT 630007 rid,'RCV-2026-630007' rn,450025 iid,210025 lid,3750059 pid,180002 sid,'يدو' old_name,'مؤسسة ماجد ذيبان الشمري للمقاولات' new_name,1.000 qty,1380.00 amount
UNION ALL
SELECT 630007 rid,'RCV-2026-630007' rn,450026 iid,210026 lid,3750075 pid,180002 sid,'يدو' old_name,'مؤسسة ماجد ذيبان الشمري للمقاولات' new_name,2.000 qty,6900.00 amount
UNION ALL
SELECT 630007 rid,'RCV-2026-630007' rn,450028 iid,210028 lid,3750140 pid,180002 sid,'يدو' old_name,'مؤسسة ماجد ذيبان الشمري للمقاولات' new_name,3.000 qty,5175.00 amount
UNION ALL
SELECT 660019 rid,'RCV-2026-660012' rn,480063 iid,240063 lid,3750223 pid,150033 sid,'يدو' old_name,'مؤسسة الأمجاد الأولى للتجارة' new_name,3.000 qty,72.45 amount
UNION ALL
SELECT 660019 rid,'RCV-2026-660012' rn,480064 iid,240064 lid,3810001 pid,180021 sid,'يدو' old_name,'شركة الفهرس المتميزة التجارية' new_name,3.000 qty,69.00 amount
UNION ALL
SELECT 660019 rid,'RCV-2026-660012' rn,480065 iid,240065 lid,3810002 pid,90017 sid,'يدو' old_name,'شركة مهارة الرقمية للتجارة' new_name,1.000 qty,138.00 amount
UNION ALL
SELECT 660019 rid,'RCV-2026-660012' rn,480066 iid,240066 lid,3810008 pid,30014 sid,'يدو' old_name,'شركة أعمال التبريد الفنية لمقاولات' new_name,1.000 qty,204.70 amount
UNION ALL
SELECT 660019 rid,'RCV-2026-660012' rn,480067 iid,240067 lid,3840008 pid,30032 sid,'يدو' old_name,'مؤسسة اشتل للتجارة' new_name,25.000 qty,423.20 amount
UNION ALL
SELECT 660019 rid,'RCV-2026-660012' rn,480068 iid,240068 lid,3840010 pid,240005 sid,'يدو' old_name,'شركة محمد سعيد بن طالب وشركاة للتجارة والصناعة' new_name,1.000 qty,1653.13 amount
UNION ALL
SELECT 660053 rid,'RCV-2026-660053' rn,480119 iid,240120 lid,3870020 pid,180016 sid,'يدوي' old_name,'مؤسسة دروب السلامة للتجارة والمقاولات' new_name,1.000 qty,28.75 amount
UNION ALL
SELECT 660053 rid,'RCV-2026-660053' rn,480120 iid,240121 lid,3870021 pid,180016 sid,'يدوي' old_name,'مؤسسة دروب السلامة للتجارة والمقاولات' new_name,1.000 qty,28.75 amount
UNION ALL
SELECT 660085 rid,'RCV-2026-660085' rn,480169 iid,240170 lid,3870065 pid,30041 sid,'يدو' old_name,'شركة روابط المدن التجارية' new_name,25.000 qty,230.00 amount
UNION ALL
SELECT 660085 rid,'RCV-2026-660085' rn,480170 iid,240171 lid,3870067 pid,30041 sid,'يدو' old_name,'شركة روابط المدن التجارية' new_name,15.000 qty,396.75 amount
UNION ALL
SELECT 660085 rid,'RCV-2026-660085' rn,480171 iid,240172 lid,3870100 pid,30058 sid,'يدو' old_name,'شركة روافد الكهرباء للتجارة' new_name,2.000 qty,39.10 amount
UNION ALL
SELECT 660085 rid,'RCV-2026-660085' rn,480172 iid,240173 lid,3870128 pid,90003 sid,'يدو' old_name,'شركة أنوار الوسام للتجارة' new_name,1.000 qty,152.00 amount
UNION ALL
SELECT 660085 rid,'RCV-2026-660085' rn,480173 iid,240174 lid,3870131 pid,30012 sid,'يدو' old_name,'شركة سالم محمد بانعيم للتجارة' new_name,14.000 qty,96.00 amount
UNION ALL
SELECT 660139 rid,'RCV-2026-660137' rn,480247 iid,240249 lid,3870209 pid,30046 sid,'يدوي' old_name,'ملحمة لبيع اللحوم الطازجة' new_name,23.000 qty,819.95 amount
UNION ALL
SELECT 660139 rid,'RCV-2026-660137' rn,480248 iid,240250 lid,3870210 pid,30047 sid,'يدوي' old_name,'مؤسسة جميلة ناصر يحي القرادي للحم' new_name,10.000 qty,368.00 amount
UNION ALL
SELECT 660139 rid,'RCV-2026-660137' rn,480249 iid,240251 lid,3870211 pid,30044 sid,'يدوي' old_name,'شركة الأهرامات الأربعة للتجارة' new_name,8.000 qty,139.20 amount
UNION ALL
SELECT 720004 rid,'RCV-2026-690002' rn,540031 iid,300031 lid,3870226 pid,150010 sid,'فات' old_name,'مؤسسة أبراج السماحة التجارية' new_name,20.000 qty,161.00 amount
UNION ALL
SELECT 720004 rid,'RCV-2026-690002' rn,540032 iid,300032 lid,3870234 pid,30040 sid,'فات' old_name,'برج الحضارة' new_name,20.000 qty,46.00 amount
UNION ALL
SELECT 720004 rid,'RCV-2026-690002' rn,540036 iid,300036 lid,3870270 pid,210040 sid,'فات' old_name,'مؤسسة البوابة الأولي الزراعيه' new_name,4.000 qty,230.00 amount
UNION ALL
SELECT 720004 rid,'RCV-2026-690002' rn,540037 iid,300037 lid,3870272 pid,90017 sid,'فات' old_name,'شركة مهارة الرقمية للتجارة' new_name,2.000 qty,276.00 amount
UNION ALL
SELECT 720004 rid,'RCV-2026-690002' rn,540038 iid,300038 lid,3870273 pid,150022 sid,'فات' old_name,'شركة عطا لتجارة الالكترونيات' new_name,1.000 qty,17.25 amount
UNION ALL
SELECT 720004 rid,'RCV-2026-690002' rn,540039 iid,300039 lid,3870274 pid,150022 sid,'فات' old_name,'شركة عطا لتجارة الالكترونيات' new_name,1.000 qty,5.75 amount
UNION ALL
SELECT 720004 rid,'RCV-2026-690002' rn,540043 iid,300043 lid,3870279 pid,120004 sid,'فات' old_name,'شركة بيت السيور لتجارة الجملة والتجزئة' new_name,2.000 qty,34.50 amount
UNION ALL
SELECT 720004 rid,'RCV-2026-690002' rn,540044 iid,300044 lid,3870280 pid,30069 sid,'فات' old_name,'شركة تقنيات الدهان للتجارة' new_name,3.000 qty,1328.25 amount
) m
JOIN warehouse_receipts r ON r.id=m.rid AND r.receiptNumber=m.rn AND r.catalogSupplierId=150004
JOIN warehouse_receipt_items i ON i.id=m.iid AND i.receiptId=r.id AND i.purchaseOrderItemId=m.pid
JOIN inventory_lots l ON l.id=m.lid AND l.receiptId=r.id AND l.receiptItemId=i.id AND l.purchaseOrderItemId=m.pid
JOIN purchase_order_items p ON p.id=m.pid
JOIN catalog_suppliers c ON c.id=m.sid AND c.isActive=1 AND c.nameAr=m.new_name
WHERE DATABASE()='cmms' AND l.catalogSupplierId=150004 AND p.supplierName=m.old_name
AND i.receivedQuantity=m.qty AND i.lineTotal=m.amount
AND NOT EXISTS (SELECT 1 FROM warehouse_receipt_items other WHERE other.purchaseOrderItemId=p.id AND other.id<>i.id)
AND NOT EXISTS (SELECT 1 FROM delegate_pricing_bundle_items b WHERE b.reservedItemId=p.id)
FOR UPDATE;

SET @ready = (ROW_COUNT()=40);
-- Only these approved tuples. Keep the source invoice, warehouse movements, costs and dates.
UPDATE cmms.receipt_supplier_audit_20261221 a
JOIN cmms.warehouse_receipts r ON r.id=a.receipt_id AND r.receiptNumber=a.receipt_number AND r.catalogSupplierId=150004
JOIN cmms.warehouse_receipt_items i ON i.id=a.receipt_item_id AND i.receiptId=r.id
JOIN cmms.inventory_lots l ON l.id=a.lot_id AND l.receiptItemId=i.id AND l.receiptId=r.id
JOIN cmms.purchase_order_items p ON p.id=a.po_item_id AND p.id=i.purchaseOrderItemId AND p.id=l.purchaseOrderItemId
JOIN cmms.catalog_suppliers s ON s.id=a.supplier_id AND s.nameAr=a.supplier_name AND s.isActive=1
SET l.catalogSupplierId=a.supplier_id,l.updatedAt=l.updatedAt,p.supplierName=a.supplier_name,p.updatedAt=p.updatedAt
WHERE @ready=1 AND l.catalogSupplierId=150004 AND p.supplierName=a.previous_name
AND (r.id,i.id,l.id,p.id,s.id) IN (
 (510120,330153,90164,3720171,150003),
 (510120,330154,90165,3720172,30047),
 (510120,330155,90166,3720173,30048),
 (570001,390002,150002,3750249,150013),
 (570001,390003,150003,3750254,30078),
 (600006,420026,180026,3750240,30054),
 (600006,420027,180027,3750245,30054),
 (600006,420028,180028,3750246,30021),
 (600006,420029,180029,3750248,30014),
 (600006,420030,180030,3750250,150013),
 (600006,420031,180031,3750257,30033),
 (600006,420032,180032,3750258,30057),
 (630007,450023,210023,3750038,180002),
 (630007,450025,210025,3750059,180002),
 (630007,450026,210026,3750075,180002),
 (630007,450028,210028,3750140,180002),
 (660019,480063,240063,3750223,150033),
 (660019,480064,240064,3810001,180021),
 (660019,480065,240065,3810002,90017),
 (660019,480066,240066,3810008,30014),
 (660019,480067,240067,3840008,30032),
 (660019,480068,240068,3840010,240005),
 (660053,480119,240120,3870020,180016),
 (660053,480120,240121,3870021,180016),
 (660085,480169,240170,3870065,30041),
 (660085,480170,240171,3870067,30041),
 (660085,480171,240172,3870100,30058),
 (660085,480172,240173,3870128,90003),
 (660085,480173,240174,3870131,30012),
 (660139,480247,240249,3870209,30046),
 (660139,480248,240250,3870210,30047),
 (660139,480249,240251,3870211,30044),
 (720004,540031,300031,3870226,150010),
 (720004,540032,300032,3870234,30040),
 (720004,540036,300036,3870270,210040),
 (720004,540037,300037,3870272,90017),
 (720004,540038,300038,3870273,150022),
 (720004,540039,300039,3870274,150022),
 (720004,540043,300043,3870279,120004),
 (720004,540044,300044,3870280,30069)
);

SELECT COUNT(*) AS verified_items, COUNT(DISTINCT a.receipt_id) AS verified_receipts, SUM(i.lineTotal) AS verified_total
FROM cmms.receipt_supplier_audit_20261221 a
JOIN cmms.inventory_lots l ON l.id=a.lot_id AND l.catalogSupplierId=a.supplier_id
JOIN cmms.purchase_order_items p ON p.id=a.po_item_id AND p.supplierName=a.supplier_name
JOIN cmms.warehouse_receipt_items i ON i.id=a.receipt_item_id
WHERE @ready=1;
-- Only after verifying exactly 40 / 9 / 26319.13 without errors, issue COMMIT in this session.
-- Otherwise issue ROLLBACK. DDL is separate and leaves an empty audit table on rollback.
