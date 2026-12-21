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

import {github, javascript} from "projen";


import {TypeScriptProject} from "projen/lib/typescript";
// @ts-ignore
import {PnpmWorkspace} from "./projenrc/pnpm";
// @ts-ignore
import {Nx} from "./projenrc/nx";

// @ts-ignore
import {overrideFormatting, zipLambdaFunction, zipRuntime} from "./projenrc/utils";
import {ReleaseTrigger} from "projen/lib/release";
import {NodeProject, TypeScriptModuleResolution} from "projen/lib/javascript";
import {ApprovalLevel, AwsCdkTypeScriptApp} from "projen/lib/awscdk";
import {TaskStep} from "projen/lib/task-model";
import {PrettierRc} from "./projenrc/prettierrc";
// @ts-ignore
import {pnpmOverrides} from "./projenrc/overrides";


const defaultReleaseBranch = "main";

// Pinned so `npx projen` is reproducible (it used to resolve the latest aws-cdk-lib from npm on every run).
const cdkVersion = "2.260.0";
const cdkCliVersion = "^2.1021.0";
const constructsVersion = "10.5.0";
// Node 24 LTS: the Lambdas run on nodejs24.x. (change-case 5 is ESM-only and cdk synth runs through
// CommonJS ts-node, so Node also needs require(esm), which every 24.x has.)
const nodeVersion = "24.15.0";
const pnpmVersion = "9.0.5";
const jsiiReleaseVersion = "1.94.0";
// Actions for .github/workflows/pull-request-build.yml, pinned by commit SHA.
const checkoutAction = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1"; // v7.0.1
const setupNodeAction = "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce"; // v7.2.0
// CI runs on the current Node LTS. Lambdas stay on nodejs24.x and engines.node stays at nodeVersion;
// this is only the runner's Node.
const ciNodeVersion = "26";
const codeqlInitAction = "github/codeql-action/init@536ab0cf61cdc964bbc218ac93b5274e7c297b2c"; // v4.39.7
const codeqlAnalyzeAction = "github/codeql-action/analyze@536ab0cf61cdc964bbc218ac93b5274e7c297b2c"; // v4.39.7
const namespace = "@text-to-sql-with-athena-and-snowflake";
const main = async () => {
	const root = new TypeScriptProject({
		name: `${namespace}/root`,
		defaultReleaseBranch,
		packageManager: javascript.NodePackageManager.PNPM,
		projenCommand: "pnpm dlx projen",
		pnpmVersion,
		minNodeVersion: nodeVersion,
		projenrcTs: true,
		sampleCode: false,
		license: "MIT-0",
		copyrightPeriod: "2024",
		copyrightOwner: "Amazon.com, Inc. or its affiliates. All Rights Reserved.",
		tsconfig: {
			compilerOptions: {
				target: "ES2022",
				lib: ["ES2022"]
			},
			include: ["projen/**/*.ts"]
		},
		gitignore: [".DS_Store", ".idea", "*.iml", ".$*", "appsec", 'cdk.context.json', 'metadata.json','key-pair','.nx'],
		// Jest and eslint are disabled at the root as they will be
		// configured by each subproject. Using a single jest/eslint
		// config at the root is out of scope for this walkthrough
		eslint: false,
		jest: false,

		// Disable default github actions workflows generated
		// by projen as we will generate our own later (that uses nx)
		depsUpgradeOptions: {workflow: false},
		buildWorkflow: false,
		release: false,
		devDeps: [
			"@npmcli/arborist@^10.0.5",
			"@types/npm-packlist",
			`constructs@^${constructsVersion}`,
			"prettier",
			"projen",
		]
	});
	const infrastructure = new AwsCdkTypeScriptApp({
		name: `infrastructure`,
		packageName: `${namespace}/infrastructure`,
		jsiiReleaseVersion,
		outdir: "./packages/infrastructure",
		parent: root,
		cdkVersion,
		cdkCliVersion,
		constructsVersion,
		defaultReleaseBranch,
		licensed: false,
		packageManager: root.package.packageManager,
		pnpmVersion,
		projenCommand: root.projenCommand,
		minNodeVersion: root.minNodeVersion,
		projenrcTs: true,
		sampleCode: false,
		jest: false,
		github: false,
		eslint: true,
		requireApproval: ApprovalLevel.NEVER,
		appEntrypoint: "main.ts",
		tsconfig: {
			compilerOptions: {
				target: "ESNext",
				// cdk.json runs src/main.ts through ts-node, which needs CommonJS output.
				module: "CommonJS",
				esModuleInterop: true,
				allowSyntheticDefaultImports: true,
				moduleResolution: TypeScriptModuleResolution.BUNDLER,
				strict: true,
				noEmit: true,
				isolatedModules: true
			}

		},

		eslintOptions: {

			dirs: ["src/runtime"],
			devdirs: ["test"],
			ignorePatterns: ["test/*"]
		},
		releaseTrigger: ReleaseTrigger.manual({}),
		majorVersion: 0,
		deps: [
			"@langchain/aws@^1.5.2",
			"@langchain/community@^1.1.29",
			"@langchain/core@^1.5.2",
			"langchain@^1.6.0",
			"@aws-sdk/client-ssm",
			"@aws-sdk/client-secrets-manager",
			"@aws-sdk/client-bedrock-runtime@^3.1184.0",
			"snowflake-sdk@^3.4.1",
			// Keep in step with the Powertools Lambda layer version in src/constructs/Layers.ts (the runtime uses the layer).
			"@aws-lambda-powertools/logger@^2.36.0",
			"@aws-lambda-powertools/metrics@^2.36.0",
			"@aws-lambda-powertools/tracer@^2.36.0",
			"@middy/core",
			"@types/aws-lambda",
			"@aws-sdk/client-glue@^3.1182.0",
			// No direct @smithy/types: nothing imports it, and the AWS SDK clients bring the version they need.
			"@opensearch-project/opensearch",
			"@aws-sdk/credential-provider-node"],
		devDeps: [
			// Bundled into the Lambda code by esbuild, so it stays out of the layer.
			"node-sql-parser@^5.4.0",
			"change-case@5.4.4",
			"aws-cdk-lib",
			"cdk-assets@^4.9.0",
			"cdk-nag",
			"sinon",
			"@types/sinon",
			"vitest@^4.0.0",
			// Direct pins that keep the patched versions in the lockfile (see projenrc/overrides.ts).
			"axios@^1.21.1",
			"vite@^6.4.3"
		],

	});
	// esbuild bundles the Lambda handlers (projenrc/utils.ts). projen adds it later without a version, so set it here.
	infrastructure.addDevDeps("esbuild@^0.28.2");
	// Unit tests (vitest). The test task already runs eslint.
	infrastructure.testTask.exec("vitest run");
	new PrettierRc(root);
	new PnpmWorkspace(root);
	new Nx(root); // add nx to root
	root.package.addField("packageManager", `pnpm@${pnpmVersion}`);
	root.package.file.addOverride("pnpm.overrides", pnpmOverrides);
	// projen 0.104 pins v6.1.1; keep the later bumps (pinned by commit SHA).
	root.github?.tryFindWorkflow("pull-request-lint")?.file?.addOverride(
		"jobs.validate.steps.0.uses",
		"amannn/action-semantic-pull-request@66e72920af32222769c386d81f89656ebcb6d6d5" // v6.1.4
	);
	// Build and test every pull request. No secrets and no AWS credentials: the synth step uses a fake
	// account and fixed AZ context so cdk-nag runs offline. pull_request (not pull_request_target)
	// because this job runs PR code.
	const buildWorkflow = new github.GithubWorkflow(root.github!, "pull-request-build", {
		limitConcurrency: true,
		concurrencyOptions: {group: "${{ github.workflow }}-${{ github.ref }}", cancelInProgress: true}
	});
	buildWorkflow.on({pullRequest: {}, workflowDispatch: {}});
	buildWorkflow.addJob("build", {
		name: "Build and test",
		runsOn: ["ubuntu-latest"],
		timeoutMinutes: 30,
		permissions: {contents: github.workflows.JobPermission.READ},
		steps: [
			{name: "Checkout", uses: checkoutAction, with: {"persist-credentials": false}},
			{name: "Set up Node.js", uses: setupNodeAction, with: {"node-version": ciNodeVersion}},
			{name: "Install pnpm", run: `npm install --global pnpm@${pnpmVersion}`},
			{name: "Install dependencies", run: "pnpm install --frozen-lockfile"},
			// Compiles, runs eslint and vitest, and synthesizes (with cdk-nag).
			{name: "Build", run: "npx projen build"},
			{
				name: "Synth with cdk-nag",
				run: "pnpm --dir packages/infrastructure exec cdk synth --quiet --no-version-reporting --output \"$RUNNER_TEMP/cdk.out\"",
				env: {
					CDK_DEFAULT_ACCOUNT: "123456789012",
					CDK_DEFAULT_REGION: "us-east-1",
					CDK_CONTEXT_JSON: '{"availability-zones:account=123456789012:region=us-east-1":["us-east-1a","us-east-1b","us-east-1c"]}'
				}
			},
			{name: "Check for uncommitted changes", run: "git diff --exit-code"}
		]
	});
	buildWorkflow.file?.addOverride("permissions", {contents: "read"});

	// CodeQL code scanning for the TypeScript sources and the workflows. Needs no build (build-mode none),
	// no secrets and no AWS credentials. Pull requests run on pull_request, never pull_request_target.
	const codeqlWorkflow = new github.GithubWorkflow(root.github!, "codeql", {
		limitConcurrency: true,
		concurrencyOptions: {group: "${{ github.workflow }}-${{ github.ref }}", cancelInProgress: true}
	});
	codeqlWorkflow.on({
		push: {branches: [defaultReleaseBranch]},
		pullRequest: {branches: [defaultReleaseBranch]},
		schedule: [{cron: "17 4 * * 1"}]
	});
	codeqlWorkflow.addJob("analyze", {
		name: "Analyze (${{ matrix.language }})",
		runsOn: ["ubuntu-latest"],
		timeoutMinutes: 30,
		permissions: {contents: github.workflows.JobPermission.READ, securityEvents: github.workflows.JobPermission.WRITE},
		strategy: {failFast: false, matrix: {domain: {language: ["javascript-typescript", "actions"]}}},
		steps: [
			{name: "Checkout", uses: checkoutAction, with: {"persist-credentials": false}},
			{name: "Initialize CodeQL", uses: codeqlInitAction, with: {languages: "${{ matrix.language }}", "build-mode": "none"}},
			{name: "Analyze", uses: codeqlAnalyzeAction, with: {category: "/language:${{ matrix.language }}"}}
		]
	});
	codeqlWorkflow.file?.addOverride("permissions", {contents: "read"});

	// Allow the conventional "ci" type for workflow changes (projen's default list is feat, fix, chore).
	root.github?.tryFindWorkflow("pull-request-lint")?.file?.addOverride("jobs.validate.steps.0.with.types", "feat\nfix\nchore\nci");

	// GitHub blocks pull_request_target by default in public repos since 2026-12-02
	// (startup_failure). The lint only reads the PR title, so pull_request works.
	const lintFile = root.github?.tryFindWorkflow("pull-request-lint")?.file;
	lintFile?.addDeletionOverride("on.pull_request_target");
	lintFile?.addOverride("on.pull_request", {
		types: ["labeled", "opened", "synchronize", "reopened", "ready_for_review", "edited"]
	});
	root.npmrc.addConfig("auto-install-peers", "true");
	root.tasks.tryFind("compile")?.removeStep(0);
	root.tasks.addTask("deploy", {
		receiveArgs: true
	});
	root.tasks.addTask("synth", {
		receiveArgs: true
	});
	root.tasks.addTask("destroy", {
		receiveArgs: true
	});
	root.tasks.addTask("prettier", {
		receiveArgs: true
	});
	overrideFormatting(infrastructure);

	[infrastructure].forEach(value => {

		root.tasks.tryFind("synth")?.exec(`nx synth ${value.package.packageName}`, {
			receiveArgs: true
		});
		root.tasks.tryFind("compile")?.exec(`nx build ${value.package.packageName}`, {
			receiveArgs: true
		});
		root.tasks.tryFind("prettier")?.exec(`nx prettier ${value.package.packageName}`, {
			receiveArgs: true
		});
		root.tasks.tryFind("deploy")?.exec(`nx deploy ${value.package.packageName}`, {
			receiveArgs: true
		});
		root.tasks.tryFind("destroy")?.exec(`nx destroy ${value.package.packageName}`, {
			receiveArgs: true
		});
	});
	await zipRuntime(infrastructure, [
		namespace,
		"@aws-lambda-powertools",
		"@aws-sdk",
		"@smithy",
		"@types",
		"constructs"], (p: NodeProject, esBuildExternal: string) => {
		const steps: TaskStep[] = [
			{
				exec: "rm -Rf ./lib/runtime"
			},
			{
				exec: "rm -Rf ./dist"
			},
			{
				exec: "mkdir ./dist"
			},
			...zipLambdaFunction("src/runtime/handlers/TextToSql.ts", esBuildExternal),
			...zipLambdaFunction("src/runtime/handlers/IndexTables.ts", esBuildExternal),
			{
				// Runs in the package dir; resolve dist/ before cd so no absolute path is baked into tasks.json.
				exec: `ZIP_OUT="$PWD/dist/lambdas-layer.zip" && cd /tmp/${p.name} && zip -r "$ZIP_OUT" ./nodejs`
			}
		];
		return steps;
	});
	root.addTask("generate-key-pair",{
		steps:[
			// Steps run in the root project directory; paths stay relative so tasks.json is portable.
			{
				exec: "mkdir -p ./key-pair"
			},
			{
				say: "Generating private key",
				exec: "openssl genrsa 2048 | openssl pkcs8 -topk8 -v2 des3 -inform PEM -out key-pair/snowflake.p8 -passout pass:'' -passin pass:'' -nocrypt"
			},
			{
				say: "Generating public key",
				exec: "openssl rsa -in key-pair/snowflake.p8 -pubout -out key-pair/snowflake.pub -passin pass:''"
			},
			{
				say: "Store this private key in the stack's Secrets Manager secret (see the README)",
				exec: "cat key-pair/snowflake.p8"
			},
			{
				say: "Assign this value to your snowflake user (https://docs.snowflake.com/en/user-guide/key-pair-auth#assign-the-public-key-to-a-snowflake-user)",
				exec: "cat key-pair/snowflake.pub"
			},

		]
	})
	root.synth();
};

main().then(() => {

}).catch(reason => {
	throw new Error(reason);
});