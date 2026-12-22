import { describe,expect,it,vi } from "vitest";
import { approvedLines } from "../_core/db/receipt-supplier-scope";
import { receiptDetail, receiptHeaders, supplierLines } from "../_core/db/receipt-line-suppliers";
const mock = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("../_core/db/client", () => ({ getDb: async () => ({
  select() { return this; }, from() { return this; }, innerJoin() { return this; },
  leftJoin() { return this; }, where: mock.query
}) }));
const r = {id:510120,receiptNumber:"RCV-2026-510120",vendorName:"فات"};
const line = {receiptNumber:r.receiptNumber,receiptId:r.id,id:330153,lotId:90164,purchaseOrderItemId:3720171,supplierId:150003,name:"نوف"};
describe("scoped receipt supplier correction",()=>{
 it("has 40 distinct lines, lots and purchase items in nine receipts",()=>{
   expect(approvedLines).toHaveLength(40);
   for(const col of [0,1,2,3]) expect(new Set(approvedLines.map(a=>a[col])).size).toBe(col?40:9);
 });
 it("leaves unrelated receipts alone without another query",async()=>{
   const rows=[{...r,id:7}];expect(await receiptHeaders(rows)).toEqual(rows);
   expect(mock.query).not.toHaveBeenCalled();
 });
 it("requires the exact lot, supplier, PO line and receipt",async()=>{
   for(const key of ["id","lotId","supplierId","purchaseOrderItemId","receiptId","receiptNumber"]){
     mock.query.mockResolvedValueOnce([{...line,[key]:9}]);
     expect((await supplierLines([r.id])).some(l=>l.name)).toBe(false);
   }
 });
 it("preserves pending lines and shows a partial header",async()=>{
   mock.query.mockResolvedValueOnce([line,{...line,id:111,supplierId:150004}]);
   const result=await receiptDetail(r,[{id:line.id},{id:111}]);
   expect(result.vendorName).toBe("تحديد المورد غير مكتمل");
   expect(result.items[1]).toEqual({id:111});
   expect(result.items[0]).toMatchObject({supplierName:"نوف"});
 });
 it("displays correct labels for single and mixed suppliers",async()=>{
   mock.query.mockResolvedValueOnce([line]);
   expect((await receiptHeaders([r]))[0].vendorName).toBe("نوف");
   mock.query.mockResolvedValueOnce([line,{...line,id:330154,lotId:90165,purchaseOrderItemId:3720172,supplierId:30047,name:"جميلة"}]);
   expect((await receiptHeaders([r]))[0].vendorName).toBe("عدة موردين");
 });
});