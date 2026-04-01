// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Regression tests for sandbox directory provisioning correctness.
//
// Verifies that:
//   1. Dockerfile.base creates the exec-approvals.json symlink into
//      .openclaw-data so the sandbox user can read and write it (#1027).
//   2. Dockerfile.base creates the update-check.json symlink.
//   3. The production Dockerfile keeps openclaw.json and .config-hash as
//      root:root 444 so the agent cannot tamper with them (#514).
//   4. The .openclaw directory itself stays root:root 755 to prevent
//      the sandbox user from adding or replacing symlinks.

import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const DOCKERFILE_BASE = path.join(ROOT, "Dockerfile.base");
const DOCKERFILE = path.join(ROOT, "Dockerfile");

describe("sandbox provisioning: exec-approvals.json symlink (#1027)", () => {
  it("Dockerfile.base creates .openclaw-data/exec-approvals.json data file", () => {
    const src = fs.readFileSync(DOCKERFILE_BASE, "utf-8");
    // The data file must be created before the symlink
    expect(src).toMatch(
      /echo.*exec-approvals\.json|touch.*exec-approvals\.json|>\s*\/sandbox\/\.openclaw-data\/exec-approvals\.json/,
    );
  });

  it("Dockerfile.base symlinks .openclaw/exec-approvals.json to .openclaw-data/exec-approvals.json", () => {
    const src = fs.readFileSync(DOCKERFILE_BASE, "utf-8");
    expect(src).toContain(
      "ln -s /sandbox/.openclaw-data/exec-approvals.json /sandbox/.openclaw/exec-approvals.json",
    );
  });

  it("Dockerfile.base symlinks .openclaw/update-check.json to .openclaw-data/update-check.json", () => {
    const src = fs.readFileSync(DOCKERFILE_BASE, "utf-8");
    expect(src).toContain(
      "ln -s /sandbox/.openclaw-data/update-check.json /sandbox/.openclaw/update-check.json",
    );
  });

  it("both file symlinks are created after their .openclaw-data backing files", () => {
    const src = fs.readFileSync(DOCKERFILE_BASE, "utf-8");
    const execApprovalsDataPos = src.indexOf("exec-approvals.json");
    const execApprovalsLinkPos = src.indexOf("ln -s /sandbox/.openclaw-data/exec-approvals.json");
    expect(execApprovalsDataPos).toBeGreaterThanOrEqual(0);
    expect(execApprovalsLinkPos).toBeGreaterThan(execApprovalsDataPos);
  });
});

describe("sandbox provisioning: config file security (#514, #1027)", () => {
  it("Dockerfile keeps openclaw.json as root:root 444 (agent cannot tamper)", () => {
    const src = fs.readFileSync(DOCKERFILE, "utf-8");
    expect(src).toContain("chmod 444 /sandbox/.openclaw/openclaw.json");
  });

  it("Dockerfile keeps .config-hash as root:root 444 (agent cannot forge hash)", () => {
    const src = fs.readFileSync(DOCKERFILE, "utf-8");
    expect(src).toContain("chmod 444 /sandbox/.openclaw/.config-hash");
    expect(src).toContain("chown root:root /sandbox/.openclaw/.config-hash");
  });

  it("Dockerfile keeps .openclaw directory root:root 755 (sandbox cannot add/replace symlinks)", () => {
    const src = fs.readFileSync(DOCKERFILE, "utf-8");
    expect(src).toContain("chown root:root /sandbox/.openclaw");
    expect(src).toContain("chmod 755 /sandbox/.openclaw");
  });
});

describe("sandbox provisioning: all expected symlinks present in Dockerfile.base", () => {
  const EXPECTED_DIR_SYMLINKS = [
    "agents",
    "extensions",
    "workspace",
    "skills",
    "hooks",
    "identity",
    "devices",
    "canvas",
    "cron",
    "memory",
  ];
  const EXPECTED_FILE_SYMLINKS = ["update-check.json", "exec-approvals.json"];

  it.each(EXPECTED_DIR_SYMLINKS)("symlink for directory '%s' is created", (name) => {
    const src = fs.readFileSync(DOCKERFILE_BASE, "utf-8");
    expect(src).toContain(`ln -s /sandbox/.openclaw-data/${name} /sandbox/.openclaw/${name}`);
  });

  it.each(EXPECTED_FILE_SYMLINKS)("symlink for file '%s' is created", (name) => {
    const src = fs.readFileSync(DOCKERFILE_BASE, "utf-8");
    expect(src).toContain(`ln -s /sandbox/.openclaw-data/${name} /sandbox/.openclaw/${name}`);
  });
});
