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

import * as path from "path";
import { Annotations, Aws, Duration, RemovalPolicy } from "aws-cdk-lib";
import { Architecture, Code, Function, IFunction, Runtime, Tracing } from "aws-cdk-lib/aws-lambda";

import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";

import { Construct, Dependable, IDependable } from "constructs";

import { Layers } from "./Layers";
import { Effect, PolicyStatement } from "aws-cdk-lib/aws-iam";
import { SnowflakeConnection } from "../stacks";
import { OpenSearchServerlessVectorStore } from "./OpenSearchServerlessVectorStore";

import { SnowflakeAuthentication } from "../runtime/utils";
import { IVpc, SecurityGroup, SelectedSubnets } from "aws-cdk-lib/aws-ec2";
import { Secret } from "aws-cdk-lib/aws-secretsmanager";

export interface LambdasConfig {
  layers: Layers;
  snowflakeConnection: SnowflakeConnection;
  snowflakeAuthentication: SnowflakeAuthentication;
  vectorStore: OpenSearchServerlessVectorStore;
  indexName: string;
  vpc?: IVpc;
  securityGroups?: SecurityGroup[];
  selectedSubnets?: SelectedSubnets;
  usePrivateLink: boolean;
  secret: Secret;
}

export interface SnowflakePrivateLinkLambdaConfig {}

const NOVA_EMBEDDINGS_MODEL_ID = "amazon.nova-2-multimodal-embeddings-v1:0";
const HAIKU_INFERENCE_PROFILE_ID = "us.anthropic.claude-haiku-5-5";
const HAIKU_FOUNDATION_MODEL_ID = "anthropic.claude-haiku-5-5";

/**
 * Allows invoking the Nova embeddings model in the stack Region.
 */
function novaEmbeddingsPolicy(): PolicyStatement {
  return new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["bedrock:InvokeModel"],
    resources: [`arn:${Aws.PARTITION}:bedrock:${Aws.REGION}::foundation-model/${NOVA_EMBEDDINGS_MODEL_ID}`],
  });
}

/**
 * Allows invoking Claude Haiku 5.5 through the US cross-Region inference profile.
 * The profile can route a request to the foundation model in any of its destination Regions,
 * so the foundation model is allowed in every Region, but only when called through this profile.
 */
function haikuInferenceProfilePolicies(): PolicyStatement[] {
  const inferenceProfileArn = `arn:${Aws.PARTITION}:bedrock:${Aws.REGION}:${Aws.ACCOUNT_ID}:inference-profile/${HAIKU_INFERENCE_PROFILE_ID}`;
  return [
    new PolicyStatement({
      effect: Effect.ALLOW,
      actions: ["bedrock:InvokeModel"],
      resources: [inferenceProfileArn],
    }),
    new PolicyStatement({
      effect: Effect.ALLOW,
      actions: ["bedrock:InvokeModel"],
      resources: [`arn:${Aws.PARTITION}:bedrock:*::foundation-model/${HAIKU_FOUNDATION_MODEL_ID}`],
      conditions: {
        StringEquals: {
          "bedrock:InferenceProfileArn": inferenceProfileArn,
        },
      },
    }),
  ];
}

export class Lambdas extends Construct implements IDependable {
  readonly textToSql: IFunction;
  readonly indexTables: IFunction;

  constructor(scope: Construct, id: string, config: LambdasConfig) {
    super(scope, id);
    Dependable.implement(this, {
      dependencyRoots: [this],
    });
    this.node.addValidation({
      validate(): string[] {
        const messages: string[] = [];
        return messages;
      },
    });
    if (config.snowflakeConnection.snowflakeRole == undefined) {
      Annotations.of(this).addWarning(
        "snowflakeRole is not set, so the functions run model-generated SQL as the Snowflake user's default role. Set snowflakeRole to a read-only role (see the README).",
      );
    }
    // Only set SNOWFLAKE_ROLE when a role is configured, so an unset role falls back to the user's default role.
    const snowflakeRoleEnvironment: Record<string, string> =
      config.snowflakeConnection.snowflakeRole != undefined ? { SNOWFLAKE_ROLE: config.snowflakeConnection.snowflakeRole } : {};
    const textToSqlFunctionLogGroup = new LogGroup(this, "TextToSqlFunctionLogGroup", {
      retention: RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
      logGroupName: "/aws/lambda/TextToSqlFunction",
    });
    this.textToSql = new Function(this, "TextToSqlFunction", {
      functionName: "TextToSqlFunction",
      handler: "index.onEvent",
      code: Code.fromAsset(path.join(__dirname, "..", "..", "dist", "TextToSql.zip")),
      environment: {
        LOG_LEVEL: "INFO",
        // X-Ray would otherwise store the handler response (query rows) and thrown errors (which can quote SQL) as trace metadata.
        POWERTOOLS_TRACER_CAPTURE_RESPONSE: "false",
        POWERTOOLS_TRACER_CAPTURE_ERROR: "false",
        SNOWFLAKE_ACCOUNT: config.usePrivateLink ? `${config.snowflakeConnection.snowflakeAccountId}.privatelink` : config.snowflakeConnection.snowflakeAccountId,
        SNOWFLAKE_DATABASE: config.snowflakeConnection.snowflakeDb,
        SNOWFLAKE_WAREHOUSE: config.snowflakeConnection.snowflakeWarehouse,
        SNOWFLAKE_AUTHENTICATION: JSON.stringify(config.snowflakeAuthentication),
        SNOWFLAKE_SCHEMA: config.snowflakeConnection.snowflakeSchema,
        ...snowflakeRoleEnvironment,
        SNOWFLAKE_LOG_LEVEL: "WARN",
        AOSS_REGION: Aws.REGION,
        AOSS_NODE: config.vectorStore.collection.attrCollectionEndpoint,
        AOSS_INDEX_NAME: config.indexName,
      },
      memorySize: 256,
      architecture: Architecture.ARM_64,
      // A question takes about 20 seconds end to end (embedding, vector search, Claude, Snowflake query),
      // and a cold Snowflake warehouse can add more. The function is invoked directly, with no API Gateway in front.
      timeout: Duration.seconds(90),
      // Pinned so a CDK upgrade can't move this function to a runtime the Powertools layer (:51, v2.36.0) hasn't been checked against.
      runtime: Runtime.NODEJS_24_X,
      logGroup: textToSqlFunctionLogGroup,
      layers: [config.layers.powerToolsLayer, config.layers.lambdasLayer],
      vpc: config.vpc,
      vpcSubnets: config.selectedSubnets,
      securityGroups: config.securityGroups,
      tracing: Tracing.ACTIVE,
      initialPolicy: [
        novaEmbeddingsPolicy(),
        ...haikuInferenceProfilePolicies(),
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["aoss:APIAccessAll"],
          resources: [`${config.vectorStore.collection.attrArn}`],
        }),
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["aoss:ListCollections"],
          resources: ["*"],
        }),
      ],
    });
    const indexTablesFunctionLogGroup = new LogGroup(this, "IndexTablesFunctionLogGroup", {
      retention: RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
      logGroupName: "/aws/lambda/IndexTablesFunction",
    });
    this.indexTables = new Function(this, "IndexTablesFunction", {
      functionName: "IndexTablesFunction",
      handler: "index.onEvent",
      code: Code.fromAsset(path.join(__dirname, "..", "..", "dist", "IndexTables.zip")),
      environment: {
        LOG_LEVEL: "INFO",
        // X-Ray would otherwise store the handler response (query rows) and thrown errors (which can quote SQL) as trace metadata.
        POWERTOOLS_TRACER_CAPTURE_RESPONSE: "false",
        POWERTOOLS_TRACER_CAPTURE_ERROR: "false",
        SNOWFLAKE_ACCOUNT: config.usePrivateLink ? `${config.snowflakeConnection.snowflakeAccountId}.privatelink` : config.snowflakeConnection.snowflakeAccountId,
        SNOWFLAKE_DATABASE: config.snowflakeConnection.snowflakeDb,
        SNOWFLAKE_WAREHOUSE: config.snowflakeConnection.snowflakeWarehouse,
        SNOWFLAKE_AUTHENTICATION: JSON.stringify(config.snowflakeAuthentication),
        SNOWFLAKE_SCHEMA: config.snowflakeConnection.snowflakeSchema,
        ...snowflakeRoleEnvironment,
        SNOWFLAKE_LOG_LEVEL: "WARN",
        AOSS_REGION: Aws.REGION,
        AOSS_NODE: config.vectorStore.collection.attrCollectionEndpoint,
        AOSS_INDEX_NAME: config.indexName,
      },
      memorySize: 256,
      architecture: Architecture.ARM_64,
      timeout: Duration.minutes(15),
      // Pinned so a CDK upgrade can't move this function to a runtime the Powertools layer (:51, v2.36.0) hasn't been checked against.
      runtime: Runtime.NODEJS_24_X,
      logGroup: indexTablesFunctionLogGroup,
      layers: [config.layers.powerToolsLayer, config.layers.lambdasLayer],
      vpc: config.vpc,
      tracing: Tracing.ACTIVE,
      vpcSubnets: config.selectedSubnets,
      securityGroups: config.securityGroups,
      initialPolicy: [
        novaEmbeddingsPolicy(),
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["aoss:APIAccessAll"],
          resources: [`${config.vectorStore.collection.attrArn}`],
        }),
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["aoss:ListCollections"],
          resources: ["*"],
        }),
      ],
    });
    config.vectorStore.grantFullDataAccess("index-table-function", this.indexTables.role!);
    config.vectorStore.grantFullDataAccess("text-to-sql-function", this.textToSql.role!);
    config.secret.grantRead(this.indexTables);
    config.secret.grantRead(this.textToSql);
  }
}
