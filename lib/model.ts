export type Group = { id: string; name: string; inviteToken: string }
export type Post = { id: string; caption: string; createdAt: string }

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024
export const MAX_IMAGE_PIXELS = 64_000_000
export const MAX_CAPTION_LENGTH = 140
export const MAX_GROUP_NAME_LENGTH = 60
