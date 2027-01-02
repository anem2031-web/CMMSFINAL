import { sql } from "drizzle-orm";
import { pmv2Tasks } from "../../drizzle/schema";

// Display only. The scheduler still identifies work by program, target and due date.
export const pmv2TaskReference = sql<string>`COALESCE(${pmv2Tasks.displayNumber}, ${pmv2Tasks.taskNumber})`;
