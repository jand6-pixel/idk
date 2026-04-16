#!/usr/bin/env -S npx tsx
// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

// Read the provider key from openclaw.json so the auth profile matches
// the provider key used in the model config. Hardcoding 'nvidia' breaks
// when getSandboxInferenceConfig() maps nvidia-prod/nvidia-nim to 'inference'.
// See: https://github.com/NVIDIA/NemoClaw/issues/1332
/** Read the first provider key from openclaw.json, defaulting to "inference". */
function resolveProviderKey(): string {
  const configPath = join(homedir(), ".openclaw", "openclaw.json");
  if (existsSync(configPath)) {
    try {
      const config = JSON.parse(readFileSync(configPath, "utf-8"));
      const providers = config?.models?.providers;
      if (providers && typeof providers === "object") {
        const keys = Object.keys(providers);
        if (keys.length > 0) {
          return keys[0];
        }
      }
    } catch {
      // Fall through to default
    }
  }
  return "inference";
}

const providerKey = resolveProviderKey();
const authPath = join(homedir(), ".openclaw", "agents", "main", "agent", "auth-profiles.json");
const profile = {
  [`${providerKey}:manual`]: {
    type: "api_key",
    provider: providerKey,
    keyRef: { source: "env", id: "NVIDIA_API_KEY" },
    profileId: `${providerKey}:manual`,
  },
};

mkdirSync(dirname(authPath), { recursive: true });
writeFileSync(authPath, JSON.stringify(profile));
chmodSync(authPath, 0o600);
console.log(`Wrote auth profile to ${authPath} (provider: ${providerKey})`);
