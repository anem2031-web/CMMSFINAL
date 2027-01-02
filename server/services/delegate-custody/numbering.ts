import { annualSuffix } from "../document-numbering.ts";
import { sql, type SQL } from "drizzle-orm";
import { riyadhTime } from "../timestamp-audit/clock.ts";

export interface CustodyTx {
  execute(query: SQL): Promise<unknown>;
}
export async function rows<T>(tx: CustodyTx, query: SQL): Promise<T[]> {
  const [result] = await tx.execute(query) as [unknown];
  if (!Array.isArray(result)) throw new Error("تعذرت قراءة بيانات التصفية.");
  return result as T[];
}

export async function writeOne(tx: CustodyTx, query: SQL) {
  const [result] = await tx.execute(query) as [{ affectedRows: number; insertId?: number; warningStatus?: number }];
  if (result?.affectedRows !== 1 || result.warningStatus) throw new Error("لم يكتمل حفظ بيانات التصفية.");
  return Number(result.insertId);
}

function formatCode(delegateCode: number, number: number, year?: number) {
  for (const n of [delegateCode, number]) {
    if (!Number.isSafeInteger(n) || n <= 0 || n > 4294967295) throw new Error("رقم تسلسل العهدة غير صالح.");
  }
  return "D" + String(delegateCode).padStart(2, "0") + "-" + (year === undefined ? String(number).padStart(3, "0") : annualSuffix(year, number));
}

export function statementCode(delegateCode: number, year: number, number: number) {
  if (!Number.isInteger(year) || year < 1000 || year > 9999) throw new Error("سنة كشف العهدة غير صالحة.");
  return formatCode(delegateCode, number, year);
}

// Only called in the issuing transaction, after locking the delegate's user row.
// Concurrent first-time allocations are arbitrated by the unique code constraint.
export async function allocateNumber(tx: CustodyTx, delegateId: number, now: string) {
  const date = riyadhTime(now).slice(0, 10);
  const year = Number(date.slice(0, 4));
  const [counter] = await rows<{delegateCode: number; lastNumber: number}>(tx, sql`
    SELECT delegateCode,lastNumber FROM custody_delegate_sequences WHERE delegateId=${delegateId} FOR UPDATE`);
  const [latest] = await rows<{statementYear: number; statementNumber: number; statementCode: string}>(tx, sql`
    SELECT statementYear,statementNumber,statementCode FROM custody_statements WHERE delegateId=${delegateId}
    ORDER BY statementYear DESC,statementNumber DESC LIMIT 1 FOR UPDATE`);
  if (counter) {
    // Existing statements keep their original code and occupy their sequence in the issue year.
    if (!latest || latest.statementNumber !== counter.lastNumber ||
        (latest.statementCode !== statementCode(counter.delegateCode, latest.statementYear, counter.lastNumber) &&
         latest.statementCode !== formatCode(counter.delegateCode, counter.lastNumber)))
      throw new Error("تسلسل المندوب لا يطابق آخر كشف صادر. راجع الترقيم.");
    if (year < latest.statementYear) throw new Error("سنة الإصدار أقدم من آخر كشف للمندوب. راجع توقيت الخادم.");
    const number = year === latest.statementYear ? counter.lastNumber + 1 : 1;
    const code = statementCode(counter.delegateCode, year, number);
    await writeOne(tx, sql`UPDATE custody_delegate_sequences SET lastNumber=${number},updatedAt=${now}
      WHERE delegateId=${delegateId} AND lastNumber=${counter.lastNumber}`);
    return { code, number, date };
  }
  if (latest) throw new Error("يوجد كشف سابق دون سجل ترقيم للمندوب.");
  const [last] = await rows<{delegateCode: number}>(tx, sql`
    SELECT delegateCode FROM custody_delegate_sequences ORDER BY delegateCode DESC LIMIT 1 FOR UPDATE`);
  const next = (last?.delegateCode ?? 0) + 1;
  const code = statementCode(next, year, 1);
  await writeOne(tx, sql`INSERT INTO custody_delegate_sequences
    (delegateId,delegateCode,lastNumber,createdAt,updatedAt) VALUES (${delegateId},${next},1,${now},${now})`);
  return { code, number: 1, date };
}
