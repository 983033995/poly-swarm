export const STUDIO_CLASSIC_AVATAR_IDS = [
  "aria",
  "leo",
  "theo",
  "jules",
  "mia",
] as const;

export type StudioClassicAvatarId = (typeof STUDIO_CLASSIC_AVATAR_IDS)[number];

export const EAST_ASIAN_AVATAR_IDS = [
  "ruolan",
  "zimo",
  "xiaoman",
  "ache",
  "mingyuan",
] as const;

export type EastAsianAvatarId = (typeof EAST_ASIAN_AVATAR_IDS)[number];

export const STAFF_AVATAR_IDS = [
  ...STUDIO_CLASSIC_AVATAR_IDS,
  ...EAST_ASIAN_AVATAR_IDS,
] as const;

export type StaffAvatarId = (typeof STAFF_AVATAR_IDS)[number];

export const STUDIO_CLASSIC_AVATAR_ID_SET: ReadonlySet<string> = new Set<string>(
  STUDIO_CLASSIC_AVATAR_IDS,
);

export const EAST_ASIAN_AVATAR_ID_SET: ReadonlySet<string> = new Set<string>(
  EAST_ASIAN_AVATAR_IDS,
);

export const STAFF_AVATAR_ID_SET: ReadonlySet<string> = new Set<string>(
  STAFF_AVATAR_IDS,
);

export function isStaffAvatarId(value: unknown): value is StaffAvatarId {
  return typeof value === "string" && STAFF_AVATAR_ID_SET.has(value);
}

export function isEastAsianAvatarId(value: unknown): value is EastAsianAvatarId {
  return typeof value === "string" && EAST_ASIAN_AVATAR_ID_SET.has(value);
}
