// Transaction fixtures clone their state on rollback. Keep the sequence in
// that state rather than bypassing allocation or using a process-wide counter.
export function numberingQuery(state: { sequence?: number }, series: string, sql: string, params: unknown[]) {
  if (sql.includes("document_year_sequences")) {
    const update = sql.startsWith("UPDATE");
    if (params[update ? 1 : 0] !== series) throw Error("Unexpected series");
    if (sql.startsWith("INSERT")) return [{ affectedRows: 1 }];
    if (sql.startsWith("SELECT lastNumber") && sql.includes("FOR UPDATE"))
      return [[{ lastNumber: state.sequence ?? 0 }]];
    if (update && params[3] === (state.sequence ?? 0)) {
      state.sequence = Number(params[0]);
      return [{ affectedRows: 1 }];
    }
    throw Error(sql);
  }
  if (sql.includes("AS code, NULL AS legacyId") && String(params[0]).startsWith(series + "-"))
    return [[]];
}
