// SPDX-License-Identifier: Apache-2.0
// The validation suite of LangGraph.js uses the test framework's globals (beforeAll, it, ...).
import { defineConfig } from "vitest/config";

export default defineConfig({ test: { globals: true, testTimeout: 60_000 } });
