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
import { Annotations, Match, Template } from "aws-cdk-lib/assertions";
import { SubnetType, Vpc } from "aws-cdk-lib/aws-ec2";
import { describe, expect, it } from "vitest";
import { OpenSearchServerlessVectorStore } from "../src/constructs/OpenSearchServerlessVectorStore";

function networkPolicy(stack: Stack): any[] {
  const policies = Template.fromStack(stack).findResources("AWS::OpenSearchServerless::SecurityPolicy", {
    Properties: { Type: "network" },
  });
  const [policy] = Object.values(policies);
  // Without a VPC endpoint the policy has no tokens, so it synthesizes to a plain JSON string.
  return JSON.parse(policy.Properties.Policy);
}

function stackWithVpc() {
  const stack = new Stack(new App(), "Test");
  const vpc = new Vpc(stack, "Vpc", { subnetConfiguration: [{ name: "isolated", subnetType: SubnetType.PRIVATE_ISOLATED }] });
  return { stack, vpc };
}

describe("OpenSearchServerlessVectorStore network policy", () => {
  it("allows public access only when allowPublicAccess is true, and never exposes the dashboard", () => {
    const stack = new Stack(new App(), "Test");
    new OpenSearchServerlessVectorStore(stack, "Store", { name: "test", description: "test", allowPublicAccess: true });
    const rules = networkPolicy(stack);
    expect(rules).toHaveLength(1);
    expect(rules[0].AllowFromPublic).toBe(true);
    expect(rules[0].Rules).toEqual([{ ResourceType: "collection", Resource: [expect.stringContaining("collection/")] }]);
  });

  it("warns when public access is enabled without a vpc, and not when a vpc is configured", () => {
    const stack = new Stack(new App(), "Test");
    new OpenSearchServerlessVectorStore(stack, "Store", { name: "test", description: "test", allowPublicAccess: true });
    Annotations.fromStack(stack).hasWarning("/Test/Store", Match.stringLikeRegexp("allows access from the public internet"));

    const { stack: vpcStack, vpc } = stackWithVpc();
    new OpenSearchServerlessVectorStore(vpcStack, "Store", { name: "test", description: "test", vpc, allowPublicAccess: true });
    Annotations.fromStack(vpcStack).hasNoWarning("/Test/Store", Match.stringLikeRegexp("public internet"));
  });

  it("fails to synthesize without a vpc unless public access is requested", () => {
    const stack = new Stack(new App(), "Test");
    new OpenSearchServerlessVectorStore(stack, "Store", { name: "test", description: "test" });
    expect(() => Template.fromStack(stack)).toThrow(/private by default.*allowPublicAccess: true/s);
  });

  it("is private by default when a vpc is configured", () => {
    const { stack, vpc } = stackWithVpc();
    new OpenSearchServerlessVectorStore(stack, "Store", { name: "test", description: "test", vpc });
    const template = Template.fromStack(stack);
    template.resourceCountIs("AWS::OpenSearchServerless::VpcEndpoint", 1);
    const policy = Object.values(template.findResources("AWS::OpenSearchServerless::SecurityPolicy", { Properties: { Type: "network" } }))[0];
    const serialized = JSON.stringify(policy.Properties.Policy);
    expect(serialized).not.toContain('\\"AllowFromPublic\\":true');
    expect(serialized).toContain('\\"AllowFromPublic\\":false');
  });

  it("keeps the public rule collection-only when a vpc is configured and public access is requested", () => {
    const { stack, vpc } = stackWithVpc();
    new OpenSearchServerlessVectorStore(stack, "Store", { name: "test", description: "test", vpc, allowPublicAccess: true });
    const policy = Object.values(Template.fromStack(stack).findResources("AWS::OpenSearchServerless::SecurityPolicy", { Properties: { Type: "network" } }))[0];
    const serialized = JSON.stringify(policy.Properties.Policy);
    // The first rule (public) lists only the collection resource type.
    const publicRule = serialized.slice(0, serialized.indexOf('AllowFromPublic\\":true'));
    expect(publicRule).toContain("collection");
    expect(publicRule).not.toContain("dashboard");
  });

  it("allows only the VPC endpoint when allowPublicAccess is false", () => {
    const { stack, vpc } = stackWithVpc();
    new OpenSearchServerlessVectorStore(stack, "Store", { name: "test", description: "test", vpc, allowPublicAccess: false });
    const template = Template.fromStack(stack);
    template.resourceCountIs("AWS::OpenSearchServerless::VpcEndpoint", 1);
    const policy = Object.values(template.findResources("AWS::OpenSearchServerless::SecurityPolicy", { Properties: { Type: "network" } }))[0];
    // The policy embeds the VPC endpoint id, so it is an Fn::Join. No rule may allow public access.
    const serialized = JSON.stringify(policy.Properties.Policy);
    expect(serialized).not.toContain('\\"AllowFromPublic\\":true');
    expect(serialized).toContain('\\"AllowFromPublic\\":false');
  });

  it("kebab-cases the collection name into the policy names", () => {
    // Renaming these replaces the live policies on redeploy, so the change-case output must stay stable.
    const stack = new Stack(new App(), "Test");
    new OpenSearchServerlessVectorStore(stack, "Store", { name: "TextToSql", description: "test", allowPublicAccess: true });
    const template = Template.fromStack(stack);
    template.hasResourceProperties("AWS::OpenSearchServerless::SecurityPolicy", { Name: "text-to-sql-security-policy", Type: "encryption" });
    template.hasResourceProperties("AWS::OpenSearchServerless::SecurityPolicy", { Name: "text-to-sql-network-policy", Type: "network" });
  });

  it("rejects allowPublicAccess: false without a VPC", () => {
    const stack = new Stack(new App(), "Test");
    new OpenSearchServerlessVectorStore(stack, "Store", { name: "test", description: "test", allowPublicAccess: false });
    expect(() => Template.fromStack(stack)).toThrow(/needs a vpc/);
  });
});
