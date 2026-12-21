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

// node-sql-parser is a devDependency on purpose: esbuild bundles it into the handler, so it stays out of the layer.
// eslint-disable-next-line import/no-extraneous-dependencies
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
 * shortcut: the parser covers most, not all, Snowflake syntax, so valid SELECTs that use MINUS, SAMPLE,
 * LISTAGG ... WITHIN GROUP or time travel are rejected (fail closed). Upgrade by extending the parser grammar
 * if a deployer needs them.
 */
export function assertReadOnlySql(sql: string | undefined | null): string {
  if (sql == undefined || sql.trim().length == 0) {
    throw new UnsafeSqlError("empty statement");
  }
  const sanitized = lexicalCheck(sql);
  if (FORBIDDEN_FUNCTIONS.test(sanitized)) {
    throw new UnsafeSqlError("functions that run system commands or build file URLs are not allowed");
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

/** SYSTEM$ functions can cancel queries or wait, and the URL builders hand out access to staged files. */
const FORBIDDEN_FUNCTIONS = /\bSYSTEM\$|\b(?:GET_PRESIGNED_URL|BUILD_SCOPED_FILE_URL|BUILD_STAGE_FILE_URL)\b/i;

/**
 * Reads the SQL the way Snowflake does, so the parser cannot disagree with Snowflake about where a statement ends.
 * Single-quoted strings end at an unescaped quote (backslash and doubled quote escape). Double-quoted identifiers
 * have only the doubled-quote escape in Snowflake, so a backslash inside one is rejected. $$...$$ strings and
 * comments (--, //, and block comments) are skipped. A semicolon outside all of these is allowed only once, at the end.
 *
 * Returns the code with string literals and comments blanked, and with quoted identifiers left in, for later checks.
 */
export function lexicalCheck(sql: string): string {
  let out = "";
  let semicolons = 0;
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    const next = sql[i + 1];
    if (c == "'") {
      i++;
      for (;;) {
        if (i >= n) throw new UnsafeSqlError("unterminated string");
        if (sql[i] == "\\") i += 2;
        else if (sql[i] == "'" && sql[i + 1] == "'") i += 2;
        else if (sql[i] == "'") break;
        else i++;
      }
      i++;
      out += " ";
    } else if (c == '"') {
      i++;
      let ident = "";
      for (;;) {
        if (i >= n) throw new UnsafeSqlError("unterminated quoted identifier");
        if (sql[i] == "\\") throw new UnsafeSqlError("a backslash inside a quoted identifier is not allowed");
        if (sql[i] == '"' && sql[i + 1] == '"') {
          ident += '"';
          i += 2;
        } else if (sql[i] == '"') {
          break;
        } else {
          ident += sql[i++];
        }
      }
      i++;
      out += ` ${ident} `;
    } else if (c == "$" && next == "$") {
      const end = sql.indexOf("$$", i + 2);
      if (end < 0) throw new UnsafeSqlError("unterminated $$ string");
      i = end + 2;
      out += " ";
    } else if ((c == "-" && next == "-") || (c == "/" && next == "/")) {
      while (i < n && sql[i] != "\n") i++;
      out += " ";
    } else if (c == "/" && next == "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end < 0) throw new UnsafeSqlError("unterminated comment");
      i = end + 2;
      out += " ";
    } else if (c == "`") {
      throw new UnsafeSqlError("backtick quoting is not Snowflake syntax");
    } else if (c == ";") {
      semicolons++;
      out += c;
      i++;
    } else {
      out += c;
      i++;
    }
  }
  if (semicolons > 1 || (semicolons == 1 && out.slice(out.indexOf(";") + 1).trim().length > 0)) {
    throw new UnsafeSqlError("only one statement is allowed");
  }
  return out;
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
