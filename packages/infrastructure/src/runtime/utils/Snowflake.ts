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

import { request } from "node:https";
import { configure, Connection, ConnectionOptions, createConnection } from "snowflake-sdk";
import { AwsApiCalls } from "./Aws";
import { Powertools } from "./Powertools";
import { assertReadOnlySql } from "./SqlGuard";

/** Longest a single generated query may run, in seconds. */
export const STATEMENT_TIMEOUT_IN_SECONDS = 60;
/** Most rows returned to the caller. Fetching stops at this many. */
export const MAX_ROWS = 1000;

const VALID_PARAMETER_REGEX = /^[\w_-]*\/[\w_-]*$/;

export interface SnowflakeApiCalls {
  /**
   * Runs SQL that a model wrote. It must be exactly one read-only SELECT, or it is rejected before it is sent.
   */
  executeReadOnly(sql: string): Promise<any[] | undefined>;
  /**
   * Runs a fixed statement the code itself defines (for example SHOW TABLES). Never pass model or user text here.
   */
  executeInternal(sql: string): Promise<any[] | undefined>;
}

export enum SnowflakeAuthenticationTypes {
  UsernameAndPassword = "UsernameAndPassword",
  KeyPair = "KeyPair",
  OAuthClientCredentials = "OAuthClientCredentials",
}

export interface SnowflakeAuthentication {
  type: SnowflakeAuthenticationTypes;
  username: string;
  parameterName: string;
}

export abstract class AbstractSnowflakeAuthentication implements SnowflakeAuthentication {
  readonly username: string;
  readonly parameterName: string;

  constructor(username: string, parameterName: string) {
    this.username = username;
    //validate that the parameter name adheres to VALID_PARAMTER_REGEX
    if (!VALID_PARAMETER_REGEX.test(parameterName)) {
      throw new Error(`Invalid parameter name: ${parameterName}. Parameter name must match the pattern: ${VALID_PARAMETER_REGEX}`);
    }
    this.parameterName = parameterName;
  }

  abstract get type(): SnowflakeAuthenticationTypes;
}

/**
 * Uses native snowflake username and password authentication.
 *
 * The password is read from the stack's Secrets Manager secret. `parameterName` is `<secret-name>/<json-key>`.
 *
 * @deprecated Snowflake no longer allows password sign-in for `TYPE = SERVICE` users, and has deprecated
 * single-factor password sign-in for every user type. A Lambda function can't complete an MFA prompt, so this
 * method doesn't work against most Snowflake accounts. Use {@link KeyPairAuthentication} instead.
 * See https://docs.snowflake.com/en/user-guide/security-mfa-rollout
 */
export class UsernameAndPasswordAuthentication extends AbstractSnowflakeAuthentication {
  readonly type: SnowflakeAuthenticationTypes = SnowflakeAuthenticationTypes.UsernameAndPassword;

  constructor(username: string, parameterName: string) {
    super(username, parameterName);
  }
}

/**
 * Uses snowflake key-pair authentication. This is the recommended method, and the only one that works for
 * `TYPE = SERVICE` users.
 *
 * The PEM-encoded, unencrypted PKCS#8 private key is read from the stack's Secrets Manager secret.
 * `parameterName` is `<secret-name>/<json-key>`.
 *
 * See https://docs.snowflake.com/en/developer-guide/node-js/nodejs-driver-authenticate#using-key-pair-authentication-and-key-pair-rotation
 */
export class KeyPairAuthentication extends AbstractSnowflakeAuthentication {
  readonly type: SnowflakeAuthenticationTypes = SnowflakeAuthenticationTypes.KeyPair;

  constructor(username: string, parameterName: string) {
    super(username, parameterName);
  }
}

/**
 * Uses snowflake external OAuth authentication with Client Credentials flow.
 *
 * The OAuth client secret is read from the stack's Secrets Manager secret. `parameterName` is `<secret-name>/<json-key>`.
 *
 * See https://docs.snowflake.com/en/developer-guide/node-js/nodejs-driver-authenticate#using-oauth
 */
export class OAuthClientCredentialsAuthentication extends AbstractSnowflakeAuthentication {
  readonly type: SnowflakeAuthenticationTypes = SnowflakeAuthenticationTypes.OAuthClientCredentials;
  readonly tokenUrl: string;
  readonly clientId: string;
  readonly scope: string;

  constructor(username: string, parameterName: string, tokenUrl: string, clientId: string, scope: string = ".default") {
    super(username, parameterName);
    this.tokenUrl = tokenUrl;
    this.clientId = clientId;
    this.scope = scope;
  }
}

export type SnowflakeAuthenticationType = UsernameAndPasswordAuthentication | KeyPairAuthentication;

export interface SnowflakeConfig {
  account: string;
  authentication: SnowflakeAuthenticationType;
  application: string;
  warehouse: string;
  database: string;
  schema: string;
  /**
   * Role for the session. When undefined, Snowflake uses the user's default role.
   */
  role?: string;
}

/**
 * Connection option keys that are safe to log. Everything else (privateKey, privateKeyPass, password, token,
 * oauthClientSecret, and any key added later) is left out, so new secret-bearing options are never logged by default.
 */
const LOGGABLE_CONNECTION_OPTIONS = ["account", "application", "username", "role", "warehouse", "database", "schema", "authenticator"] as const;

/**
 * Returns the non-secret subset of the connection options, for logging.
 */
export function loggableConnectionOptions(options: ConnectionOptions): Record<string, unknown> {
  const loggable: Record<string, unknown> = {};
  for (const key of LOGGABLE_CONNECTION_OPTIONS) {
    const value = (options as Record<string, unknown>)[key];
    if (value != undefined) {
      loggable[key] = value;
    }
  }
  return loggable;
}

export class Snowflake implements SnowflakeApiCalls {
  static instance(config: SnowflakeConfig, aws: AwsApiCalls, powertools: Powertools | undefined) {
    if (this._instance == undefined) {
      this._instance = new Snowflake(config, aws, powertools);
    }
    return this._instance;
  }

  private static _instance: Snowflake | undefined;

  private config: SnowflakeConfig;

  //@ts-ignore
  private _powertools: Powertools | undefined;
  private _aws?: AwsApiCalls;
  private _connection?: Connection;

  private constructor(config: SnowflakeConfig, aws: AwsApiCalls, powertools: Powertools | undefined) {
    this.config = config;
    this._aws = aws;
    this._powertools = powertools;
  }

  public newInstance(config: SnowflakeConfig, aws: AwsApiCalls, powertools: Powertools | undefined): SnowflakeApiCalls {
    return new Snowflake(config, aws, powertools);
  }

  private async connection(): Promise<Connection> {
    if (this._connection == undefined || !(await this._connection.isValidAsync())) {
      let options: ConnectionOptions;
      const parameterName: string = this.config.authentication.parameterName.split("/")[0];
      const parameterKey: string = this.config.authentication.parameterName.split("/")[1];
      // Only set a role when one is configured, so Snowflake falls back to the user's default role.
      const role: { role?: string } = this.config.role ? { role: this.config.role } : {};
      switch (this.config.authentication.type) {
        case SnowflakeAuthenticationTypes.KeyPair:
          const privateKeyPem = await this.getParameter(this._aws!, parameterName, parameterKey);

          options = {
            account: this.config.account,
            application: this.config.application,
            username: this.config.authentication.username,
            privateKey: privateKeyPem,
            authenticator: "SNOWFLAKE_JWT",
            warehouse: this.config.warehouse,
            database: this.config.database,
            schema: this.config.schema,
            ...role,
          };
          break;
        case SnowflakeAuthenticationTypes.UsernameAndPassword:
          this._powertools?.logger.warn(
            "UsernameAndPassword authentication is deprecated. Snowflake blocks password sign-in for TYPE = SERVICE users and single-factor password sign-in for other users. Use KeyPair authentication.",
          );
          const password = await this.getParameter(this._aws!, parameterName, parameterKey);
          options = {
            account: this.config.account,
            application: this.config.application,
            username: this.config.authentication.username,
            password: password,
            authenticator: "SNOWFLAKE",
            warehouse: this.config.warehouse,
            database: this.config.database,
            schema: this.config.schema,
            ...role,
          };
          break;
        case SnowflakeAuthenticationTypes.OAuthClientCredentials:
          const oauth = this.config.authentication as OAuthClientCredentialsAuthentication;
          const clientId = oauth.clientId;
          const clientSecret = await this.getParameter(this._aws!, parameterName, parameterKey);
          const auth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
          const tokenUrl = oauth.tokenUrl;
          const body = encodeURI(`${encodeURI("grant_type")}=${encodeURI("client_credentials")}&${encodeURI("scope")}=${encodeURI(oauth.scope)}`);
          const tokenString = await new Promise<string | undefined>((resolve, reject) => {
            const r = request(
              tokenUrl,
              {
                method: "POST",
                headers: {
                  Authorization: `Basic ${auth}`,
                  "Content-Type": "application/x-www-form-urlencoded",
                  "Content-Length": Buffer.byteLength(body),
                },
              },
              (res) => {
                const chunks: Uint8Array[] = [];
                res.on("data", (data) => chunks.push(data));
                res.on("end", () => {
                  let resBody = Buffer.concat(chunks);
                  resolve(resBody.toString("utf8"));
                });
              },
            );
            r.on("error", reject);
            r.write(body);
            r.end();
          });
          let token: string | undefined = undefined;
          if (tokenString != undefined) {
            token = JSON.parse(tokenString)?.access_token;
          }
          options = {
            account: this.config.account,
            application: this.config.application,
            username: this.config.authentication.username,
            token: token,
            authenticator: "OAUTH",
            warehouse: this.config.warehouse,
            database: this.config.database,
            schema: this.config.schema,
            ...role,
          };
          break;
      }
      // Never log the full options: they hold the private key, password or OAuth token.
      this._powertools?.logger.info("Connecting to Snowflake", { options: loggableConnectionOptions(options) });
      const pt = this._powertools;
      this._connection = await new Promise(function (resolve, reject) {
        configure({
          // @ts-ignore
          logLevel: process.env.SNOWFLAKE_LOG_LEVEL != undefined ? process.env.SNOWFLAKE_LOG_LEVEL : "INFO",
          // snowflake-sdk 3.4.0 turned OCSP certificate revocation checks off by default.
          // Keep them on, as they were with snowflake-sdk 1.x.
          disableOCSPChecks: false,
        });
        const con = createConnection(options);
        con.connect((err, conn) => {
          if (err != undefined) {
            pt?.logger.error(`${err.name} - ${err.message}`);
            reject(err);
          } else {
            pt?.logger.info("Connected to Snowflake");
            resolve(conn);
          }
        });
      });
    }
    return this._connection;
  }

  async getParameter(aws: AwsApiCalls, parameterName: string, parameterKey: string): Promise<string> {
    const response = await aws.getSecretValue({
      SecretId: parameterName,
    });
    if (response.SecretString) {
      return JSON.parse(response.SecretString)[parameterKey];
    } else {
      throw new Error("Missing SecretString");
    }
  }

  async executeReadOnly(sql: string): Promise<any[] | undefined> {
    return this.run(assertReadOnlySql(sql));
  }

  async executeInternal(sql: string): Promise<any[] | undefined> {
    return this.run(sql);
  }

  private async run(sqlText: string): Promise<any[] | undefined> {
    const connection = await this.connection();

    const isConnectionValid = await connection.isValidAsync();
    if (isConnectionValid) {
      return new Promise(function (resolve, reject) {
        connection.execute({
          sqlText,
          // Second layer: Snowflake itself refuses a second statement and stops a query that runs too long.
          parameters: { MULTI_STATEMENT_COUNT: 1, STATEMENT_TIMEOUT_IN_SECONDS },
          // Stream the rows so that fetching stops at the cap.
          streamResult: true,
          complete: (err, stmt) => {
            if (err != undefined) {
              reject(err);
              return;
            }
            const rows: any[] = [];
            stmt
              .streamRows({ start: 0, end: MAX_ROWS - 1 })
              .on("data", (row: any) => rows.push(row))
              .on("error", reject)
              .on("end", () => resolve(rows));
          },
        });
      });
    } else {
      throw new Error("Connection is not valid");
    }
  }
}
