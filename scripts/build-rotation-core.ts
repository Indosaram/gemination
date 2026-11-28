#!/usr/bin/env bun
import { buildRotationCore, resolveCorePaths } from "../src/rotation-client.ts";

const built = buildRotationCore();
const paths = resolveCorePaths();
console.log(`rotation-core: ${built}`);
if (paths.cargo) console.log(`cargo:         ${paths.cargo}`);
