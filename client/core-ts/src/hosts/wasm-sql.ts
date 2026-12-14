import { setSqlCounted } from "../../../../web/src/core/wasm-sql.ts";
import { sqlCounted } from "../spent.ts";

setSqlCounted(sqlCounted);

export * from "../../../../web/src/core/wasm-sql.ts";
