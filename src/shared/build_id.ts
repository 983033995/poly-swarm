declare const __POLY_SWARM_BUILD_ID__: string | undefined;
declare const __POLY_SWARM_ADAPTER_BUILD_SHA256__: string | undefined;

export function getBuildId(): string {
  return typeof __POLY_SWARM_BUILD_ID__ === "string" && __POLY_SWARM_BUILD_ID__.length > 0
    ? __POLY_SWARM_BUILD_ID__
    : "dev";
}

/** Hash of the adapter implementation inputs; changes invalidate execution qualification. */
export function getAdapterBuildSha256(): string | null {
  return typeof __POLY_SWARM_ADAPTER_BUILD_SHA256__ === "string" && /^[a-f0-9]{64}$/i.test(__POLY_SWARM_ADAPTER_BUILD_SHA256__)
    ? __POLY_SWARM_ADAPTER_BUILD_SHA256__
    : null;
}
