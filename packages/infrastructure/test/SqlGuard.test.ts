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

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createConnection: vi.fn(),
  configure: vi.fn(),
}));

vi.mock("snowflake-sdk", () => ({
  configure: mocks.configure,
  createConnection: mocks.createConnection,
}));

import { KeyPairAuthentication, Snowflake, SnowflakeConfig } from "../src/runtime/utils/Snowflake";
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
  "chain hidden after a comment": "SELECT 1 /* x */; DELETE FROM t",
  "chain hidden after a line comment": "SELECT 1; -- harmless\nDELETE FROM t",
  "comment before drop": "/* SELECT */ DROP TABLE t",
  "cte wrapping a delete": "WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d",
  "cte wrapping an update": "WITH u AS (UPDATE t SET a = 1 RETURNING *) SELECT * FROM u",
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

describe("Snowflake.execute with model-generated SQL", () => {
  const config: SnowflakeConfig = {
    account: "org-account",
    authentication: new KeyPairAuthentication("USER", "secret/key"),
    application: "app",
    warehouse: "WH",
    database: "DB",
    schema: "PUBLIC",
  };
  const aws = { getSecretValue: vi.fn(async () => ({ SecretString: JSON.stringify({ key: "fake" }) })) };

  beforeEach(() => {
    mocks.createConnection.mockReset();
    mocks.createConnection.mockReturnValue({
      connect: (cb: (err: unknown, conn: unknown) => void) => cb(undefined, connection),
    });
  });

  const executed: Record<string, unknown>[] = [];
  const connection = {
    isValidAsync: async () => true,
    execute: (options: { complete: (err: unknown, stmt: unknown, rows: unknown[]) => void } & Record<string, unknown>) => {
      executed.push(options);
      options.complete(undefined, {}, Array.from({ length: 1500 }, (_v, i) => ({ i })));
    },
  };

  beforeEach(() => {
    executed.length = 0;
  });

  it.each(Object.values(REJECTED))("never sends %s to Snowflake", async (sql) => {
    const snowflake = Snowflake.instance(config, aws as any, undefined).newInstance(config, aws as any, undefined);
    await expect(snowflake.execute(sql)).rejects.toThrow(UnsafeSqlError);
    expect(executed).toHaveLength(0);
    expect(mocks.createConnection).not.toHaveBeenCalled();
  });

  it("runs a SELECT with a one-statement setting and a timeout, and caps the rows", async () => {
    const snowflake = Snowflake.instance(config, aws as any, undefined).newInstance(config, aws as any, undefined);
    const rows = await snowflake.execute("SELECT 1");
    expect(executed).toHaveLength(1);
    expect(executed[0].parameters).toEqual({ MULTI_STATEMENT_COUNT: 1, STATEMENT_TIMEOUT_IN_SECONDS: 60 });
    expect(rows).toHaveLength(1000);
  });
});
