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

import { App, Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { Code, LayerVersion } from "aws-cdk-lib/aws-lambda";
import { Secret } from "aws-cdk-lib/aws-secretsmanager";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Lambdas } from "../src/constructs/Lambdas";
import { OpenSearchServerlessVectorStore } from "../src/constructs/OpenSearchServerlessVectorStore";
import { onEventHandler as indexTables } from "../src/runtime/handlers/IndexTables";
import { onEventHandler as textToSql } from "../src/runtime/handlers/TextToSql";

const QUESTION = "Which customers in the secret-question-marker segment churned?";
const SQL = "SELECT secret_sql_marker FROM IMDB.PUBLIC.TITLES";
const ROW_VALUE = "secret-row-marker";

describe("handlers log identifiers, not queries or results", () => {
  it("TextToSql keeps the question, model output, SQL and rows out of every log call", async () => {
    const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const model = `\`\`\`sql\n${SQL}\n\`\`\``;
    const tools: any = {
      powertools: { logger },
      aoss: { similaritySearch: vi.fn(async () => [{ pageContent: "secret-metadata-marker" }]) },
      aws: { invokeModel: vi.fn(async () => ({ body: { transformToString: () => JSON.stringify({ content: [{ type: "text", text: model }] }) } })) },
      snowflake: { executeReadOnly: vi.fn(async () => [{ NAME: ROW_VALUE }]) },
    };
    await textToSql({ human: QUESTION }, {} as any, (() => {}) as any, tools);
    const logged = JSON.stringify(Object.values(logger).flatMap((fn) => fn.mock.calls));
    expect(logged).not.toContain("secret-question-marker");
    expect(logged).not.toContain("secret_sql_marker");
    expect(logged).not.toContain(ROW_VALUE);
    expect(logged).not.toContain("secret-metadata-marker");
    expect(logged).toContain(`"questionLength":${QUESTION.length}`);
    expect(logged).toContain('"rowCount":1');
  });

  it("TextToSql keeps the question out of the log when nothing matches", async () => {
    const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const tools: any = { powertools: { logger }, aoss: { similaritySearch: vi.fn(async () => []) } };
    await textToSql({ human: QUESTION }, {} as any, (() => {}) as any, tools);
    expect(JSON.stringify(Object.values(logger).flatMap((fn) => fn.mock.calls))).not.toContain("secret-question-marker");
  });

  it("IndexTables does not log the event or the table definitions", async () => {
    const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const tools: any = {
      powertools: { logger },
      aoss: { addDocuments: vi.fn(async () => {}), similaritySearch: vi.fn(async () => [{}]), indexExists: vi.fn(async () => true) },
      snowflake: {
        executeInternal: vi.fn(async (sql: string) =>
          sql.startsWith("show tables")
            ? [{ database_name: "D", name: "secret-table-marker", schema_name: "S", comment: "secret-comment-marker" }]
            : [{ column_name: "C", data_type: { type: "TEXT", nullable: true }, comment: "" }],
        ),
      },
    };
    await Promise.resolve(indexTables({ note: "secret-event-marker" } as any, {} as any, (() => {}) as any, tools)).catch(() => {});
    const logged = JSON.stringify(Object.values(logger).flatMap((fn) => fn.mock.calls));
    expect(logged).not.toContain("secret-event-marker");
    expect(logged).not.toContain("secret-table-marker");
    expect(logged).not.toContain("secret-comment-marker");
  });
});

describe("Lambda log configuration", () => {
  afterEach(() => vi.restoreAllMocks());

  it("defaults to INFO and WARN, with no TRACE, no DEBUG=opensearch and no X-Ray response or error capture", () => {
    vi.spyOn(Code, "fromAsset").mockReturnValue(Code.fromInline("exports.onEvent = async () => {};"));
    const stack = new Stack(new App(), "Test");
    const layer = LayerVersion.fromLayerVersionArn(stack, "Layer", "arn:aws:lambda:us-east-1:111111111111:layer:test:1");
    const otherLayer = LayerVersion.fromLayerVersionArn(stack, "OtherLayer", "arn:aws:lambda:us-east-1:111111111111:layer:other:1");
    new Lambdas(stack, "Lambdas", {
      layers: { powerToolsLayer: layer, lambdasLayer: otherLayer } as any,
      snowflakeConnection: { snowflakeAccountId: "acct", snowflakeDb: "db", snowflakeWarehouse: "wh", snowflakeSchema: "PUBLIC", snowflakeRole: "R" },
      snowflakeAuthentication: { type: "KeyPair", username: "u", parameterName: "p" } as any,
      vectorStore: new OpenSearchServerlessVectorStore(stack, "Store", { name: "test", description: "test", allowPublicAccess: true }),
      indexName: "idx",
      usePrivateLink: false,
      secret: new Secret(stack, "Secret"),
    });
    const functions = Object.values(Template.fromStack(stack).findResources("AWS::Lambda::Function", { Properties: { Runtime: "nodejs24.x" } }));
    expect(functions).toHaveLength(2);
    for (const fn of functions) {
      const env = fn.Properties.Environment.Variables;
      expect(env.LOG_LEVEL).toBe("INFO");
      expect(env.SNOWFLAKE_LOG_LEVEL).toBe("WARN");
      expect(env).not.toHaveProperty("DEBUG");
      expect(env.POWERTOOLS_TRACER_CAPTURE_RESPONSE).toBe("false");
      expect(env.POWERTOOLS_TRACER_CAPTURE_ERROR).toBe("false");
    }
  });
});
