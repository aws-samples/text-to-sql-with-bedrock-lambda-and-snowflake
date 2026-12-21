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

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createConnection: vi.fn(),
  configure: vi.fn(),
}));

vi.mock("snowflake-sdk", () => ({
  configure: mocks.configure,
  createConnection: mocks.createConnection,
}));

import { onEventHandler as indexTables, quoteIdentifier } from "../src/runtime/handlers/IndexTables";
import { onEventHandler as textToSql } from "../src/runtime/handlers/TextToSql";
import { KeyPairAuthentication, MAX_ROWS, Snowflake, SnowflakeConfig } from "../src/runtime/utils/Snowflake";
import { assertReadOnlySql, UnsafeSqlError } from "../src/runtime/utils/SqlGuard";

const ALLOWED = [
  "SELECT t.* FROM IMDB.PUBLIC.TITLES t WHERE LOWER(t.GENRES) LIKE '%action%';",
  "select 1",
  "WITH a AS (SELECT 1 AS x) SELECT * FROM a",
  "SELECT t.PRIMARYTITLE, t.RUNTIMEMINUTES FROM IMDB.PUBLIC.TITLES t WHERE t.RUNTIMEMINUTES IS NOT NULL ORDER BY t.RUNTIMEMINUTES DESC LIMIT 1;",
  "SELECT * FROM t WHERE a ILIKE '%x%' LIMIT 5",
  "SELECT * FROM t QUALIFY ROW_NUMBER() OVER (PARTITION BY a ORDER BY b) = 1",
  "SELECT a FROM t UNION ALL SELECT a FROM u",
  "SELECT * FROM t -- a trailing ; in a comment\n",
  "SELECT * FROM t WHERE note = 'a; DROP TABLE t'",
  "SELECT * FROM t WHERE note = 'it''s; fine'",
  "SELECT * FROM t WHERE note = 'a\\'; b'",
  'SELECT "a;b" FROM t',
  'SELECT "a""; b" FROM t',
  "SELECT $$a; b$$ AS x",
  "SELECT 1 /* ; */ ;  -- done",
];

const REJECTED: Record<string, string> = {
  "drop table": "DROP TABLE t",
  "update": "UPDATE t SET a = 1",
  "delete": "DELETE FROM t",
  "insert": "INSERT INTO t VALUES (1)",
  "create table as select": "CREATE TABLE x AS SELECT 1",
  "select into": "SELECT * INTO x FROM t",
  "semicolon chain, drop": "SELECT 1; DROP TABLE t",
  "semicolon chain, update": "SELECT 1; UPDATE t SET a = 1;",
  "trailing double semicolon": "SELECT 1;;",
  "chain hidden after a comment": "SELECT 1 /* x */; DELETE FROM t",
  "chain hidden after a line comment": "SELECT 1; -- harmless\nDELETE FROM t",
  "comment before drop": "/* SELECT */ DROP TABLE t",
  "cte wrapping a delete": "WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d",
  "cte wrapping an update": "WITH u AS (UPDATE t SET a = 1 RETURNING *) SELECT * FROM u",
  "backslash in a quoted identifier": 'SELECT "a\\"; DROP TABLE t; --"',
  "backslash in a quoted identifier, no chain": 'SELECT "a\\" FROM t',
  "backtick identifier": "SELECT `a; DROP TABLE t; --` FROM t",
  "unterminated string": "SELECT 'a",
  "unterminated comment": "SELECT 1 /* ; DROP TABLE t",
  "system function": "SELECT SYSTEM$CANCEL_ALL_QUERIES(1)",
  "system wait": "SELECT system$wait(10)",
  "quoted system function": 'SELECT "SYSTEM$WAIT"(10)',
  "presigned url": "SELECT GET_PRESIGNED_URL(@s, 'f')",
  "scoped file url": "SELECT BUILD_SCOPED_FILE_URL(@s, 'f')",
  "stage file url": "SELECT build_stage_file_url(@s, 'f')",
  "copy into stage": "COPY INTO @my_stage FROM t",
  "copy into location": "COPY INTO 's3://bucket/path/' FROM (SELECT * FROM t)",
  "put": "PUT file:///tmp/f.csv @my_stage",
  "get": "GET @my_stage file:///tmp/",
  "unload": "UNLOAD INTO @my_stage FROM t",
  "call": "CALL my_proc()",
  "set": "SET a = 1",
  "use role": "USE ROLE ACCOUNTADMIN",
  "alter session": "ALTER SESSION SET QUERY_TAG = 'x'",
  "grant": "GRANT ALL ON t TO ROLE r",
  "show": "show tables",
  "empty": "",
  "whitespace": "   ",
  "not sql": "tell me a joke",
};

describe("assertReadOnlySql", () => {
  it.each(ALLOWED)("allows %s", (sql) => {
    expect(assertReadOnlySql(sql)).toBe(sql);
  });

  it.each(Object.entries(REJECTED))("rejects %s", (_name, sql) => {
    expect(() => assertReadOnlySql(sql)).toThrow(UnsafeSqlError);
  });

  it("rejects a missing statement", () => {
    expect(() => assertReadOnlySql(undefined)).toThrow(UnsafeSqlError);
  });
});

describe("Snowflake class", () => {
  const config: SnowflakeConfig = {
    account: "org-account",
    authentication: new KeyPairAuthentication("USER", "secret/key"),
    application: "app",
    warehouse: "WH",
    database: "DB",
    schema: "PUBLIC",
  };
  const aws = { getSecretValue: vi.fn(async () => ({ SecretString: JSON.stringify({ key: "fake" }) })) };

  let executed: Record<string, any>[] = [];
  let streamedRange: unknown;
  const connection = {
    isValidAsync: async () => true,
    execute: (options: Record<string, any>) => {
      executed.push(options);
      options.complete(undefined, {
        streamRows: (range: unknown) => {
          streamedRange = range;
          return Readable.from(Array.from({ length: 1500 }, (_v, i) => ({ i })).slice(0, MAX_ROWS));
        },
      });
    },
  };

  function snowflake() {
    return Snowflake.instance(config, aws as any, undefined).newInstance(config, aws as any, undefined);
  }

  beforeEach(() => {
    executed = [];
    streamedRange = undefined;
    mocks.createConnection.mockReset();
    mocks.createConnection.mockReturnValue({
      connect: (cb: (err: unknown, conn: unknown) => void) => cb(undefined, connection),
    });
  });

  it.each(Object.values(REJECTED))("never sends %s to Snowflake from executeReadOnly", async (sql) => {
    await expect(snowflake().executeReadOnly(sql)).rejects.toThrow(UnsafeSqlError);
    expect(executed).toHaveLength(0);
    expect(mocks.createConnection).not.toHaveBeenCalled();
  });

  it("runs a SELECT with a one-statement setting and a timeout, and stops fetching at the row cap", async () => {
    const rows = await snowflake().executeReadOnly("SELECT 1");
    expect(executed).toHaveLength(1);
    expect(executed[0].parameters).toEqual({ MULTI_STATEMENT_COUNT: 1, STATEMENT_TIMEOUT_IN_SECONDS: 60 });
    expect(executed[0].streamResult).toBe(true);
    expect(streamedRange).toEqual({ start: 0, end: MAX_ROWS - 1 });
    expect(rows).toHaveLength(MAX_ROWS);
  });

  it("runs the fixed statements IndexTables uses, with the same one-statement setting", async () => {
    const instance = snowflake();
    await instance.executeInternal("show tables");
    await instance.executeInternal(`show columns in table ${quoteIdentifier("MY TABLE")}`);
    expect(executed.map((e) => e.sqlText)).toEqual(["show tables", 'show columns in table "MY TABLE"']);
    for (const e of executed) {
      expect(e.parameters.MULTI_STATEMENT_COUNT).toBe(1);
    }
  });

  it("quotes identifiers", () => {
    expect(quoteIdentifier('a"b; drop')).toBe('"a""b; drop"');
  });
});

describe("handlers use the right method", () => {
  function fakeSnowflake() {
    return {
      executeReadOnly: vi.fn(async (_sql: string) => [{ ok: 1 }]),
      executeInternal: vi.fn(async (sql: string) => (sql.startsWith("show tables") ? [{ database_name: "D", name: "T", schema_name: "S", comment: "" }] : [{ column_name: "C", data_type: { type: "TEXT", nullable: true }, comment: "" }])),
    };
  }
  const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

  it("TextToSql sends model SQL to executeReadOnly only", async () => {
    const snowflake = fakeSnowflake();
    const model = "```sql\nSELECT 1\n```";
    const tools: any = {
      powertools: { logger },
      aoss: { similaritySearch: vi.fn(async () => [{ pageContent: "meta" }]) },
      aws: { invokeModel: vi.fn(async () => ({ body: { transformToString: () => JSON.stringify({ content: [{ type: "text", text: model }] }) } })) },
      snowflake,
    };
    await textToSql({ human: "q" }, {} as any, (() => {}) as any, tools);
    expect(snowflake.executeReadOnly).toHaveBeenCalledTimes(1);
    expect(snowflake.executeInternal).not.toHaveBeenCalled();
  });

  it("the TextToSql source never mentions executeInternal", () => {
    const source = readFileSync(join(__dirname, "..", "src", "runtime", "handlers", "TextToSql.ts"), "utf8");
    expect(source).not.toContain("executeInternal");
  });

  it("IndexTables source uses only fixed statements and executeInternal", () => {
    const source = readFileSync(join(__dirname, "..", "src", "runtime", "handlers", "IndexTables.ts"), "utf8");
    expect(source).not.toContain("executeReadOnly");
    expect(source).toContain('executeInternal("show tables")');
  });

  it("IndexTables does not call executeReadOnly", async () => {
    const snowflake = fakeSnowflake();
    const tools: any = {
      powertools: { logger },
      aoss: { addDocuments: vi.fn(async () => {}), similaritySearch: vi.fn(async () => [{}]), indexExists: vi.fn(async () => true) },
      snowflake,
    };
    await Promise.resolve(indexTables({} as any, {} as any, (() => {}) as any, tools)).catch(() => {});
    expect(snowflake.executeInternal.mock.calls.map((c) => c[0])).toEqual(["show tables", 'show columns in table "T"']);
    expect(snowflake.executeReadOnly).not.toHaveBeenCalled();
  });
});
