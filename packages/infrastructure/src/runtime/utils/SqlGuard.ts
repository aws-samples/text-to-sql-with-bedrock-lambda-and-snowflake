/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this
 * software and associated documentation files (the "Software"), to deal in the Software
 * without restriction, including without limitation the rights to use, copy, modify,
 * merge, publish, distribute, sublicense, and/or sell copies of the Software, and to
 * permit persons to whom the Software is furnished to do so.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED,
 * INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A
 * PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT
 * HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
 * OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
 * SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 */

import { Parser } from "node-sql-parser/build/snowflake";

export class UnsafeSqlError extends Error {
  constructor(reason: string) {
    super(`Rejected SQL: ${reason}`);
    this.name = "UnsafeSqlError";
  }
}

/**
 * Accepts exactly one read-only SELECT (or WITH ... SELECT) statement, and returns it.
 * Anything else throws {@link UnsafeSqlError}: several statements, DDL, DML, COPY/PUT/GET/UNLOAD-style
 * statements, CALL, SET, SELECT ... INTO, and text the Snowflake parser cannot read.
 *
 * This check is one layer. The Snowflake role the Lambda connects with must also be read-only.
 *
 * shortcut: the parser covers most, not all, Snowflake syntax, so unusual but valid SELECTs can be rejected
 * (fail closed). Upgrade by extending the parser grammar if a deployer needs more syntax.
 */
export function assertReadOnlySql(sql: string | undefined | null): string {
  if (sql == undefined || sql.trim().length == 0) {
    throw new UnsafeSqlError("empty statement");
  }
  let ast;
  try {
    ast = new Parser().astify(sql, { database: "snowflake" });
  } catch {
    throw new UnsafeSqlError("the statement could not be parsed as a single SQL statement");
  }
  const statements = Array.isArray(ast) ? ast : [ast];
  if (statements.length != 1) {
    throw new UnsafeSqlError("only one statement is allowed");
  }
  const statement = statements[0] as unknown as Record<string, unknown>;
  if (statement.type != "select") {
    throw new UnsafeSqlError(`statement type '${String(statement.type)}' is not allowed, only SELECT`);
  }
  if (containsInto(statement)) {
    throw new UnsafeSqlError("SELECT ... INTO is not allowed");
  }
  if (containsWriteStatement(statement)) {
    throw new UnsafeSqlError("a nested statement that changes data or objects is not allowed");
  }
  return sql;
}

/**
 * Statement types that must not appear anywhere in the tree. The parser accepts a data-changing statement
 * inside a CTE (WITH x AS (UPDATE ...) SELECT ...), so the top-level type alone is not enough.
 */
const WRITE_STATEMENT_TYPES = new Set([
  "insert",
  "update",
  "delete",
  "replace",
  "merge",
  "create",
  "drop",
  "alter",
  "truncate",
  "rename",
  "call",
  "set",
  "use",
  "grant",
  "revoke",
  "lock",
  "unlock",
  "load_data",
  "copy",
  "put",
  "get",
  "unload",
  "execute",
  "transaction",
  "begin",
  "commit",
  "rollback",
  "comment",
  "undrop",
]);

function containsWriteStatement(node: unknown): boolean {
  if (node == null || typeof node != "object") {
    return false;
  }
  if (Array.isArray(node)) {
    return node.some(containsWriteStatement);
  }
  const record = node as Record<string, unknown>;
  if (typeof record.type == "string" && WRITE_STATEMENT_TYPES.has(record.type.toLowerCase())) {
    return true;
  }
  return Object.values(record).some(containsWriteStatement);
}

/**
 * Looks for SELECT ... INTO in the statement and in its set operations, CTEs and sub-queries.
 */
function containsInto(node: unknown): boolean {
  if (node == null || typeof node != "object") {
    return false;
  }
  if (Array.isArray(node)) {
    return node.some(containsInto);
  }
  const record = node as Record<string, unknown>;
  const into = record.into as { position?: unknown; expr?: unknown } | undefined;
  if (into != undefined && (into.position != undefined || into.expr != undefined)) {
    return true;
  }
  return Object.values(record).some(containsInto);
}
