import { z } from 'zod';
import { UserRole } from '../../shared/constants/index.js';

/**
 * Body schema for `POST /api/users` and `POST /api/users/team`.
 *
 * Business domain: admin provisioning of org users. Role defaults to VIEWER so
 * least privilege applies unless an admin explicitly elevates the account.
 */
export const CreateUserBodySchema = z.object({
  email: z.string().email(),
  name: z.string().min(1),
  role: z.nativeEnum(UserRole).default(UserRole.VIEWER),
  /** On-chain carrier address (#1042) — DRIVER users with one get carrier-whitelisted. */
  walletAddress: z.string().optional(),
});

/**
 * Query schema for `GET /api/users`.
 *
 * Business domain: admin/manager user directory listing.
 *
 * Supports two pagination modes (see docs/PAGINATION.md):
 *   - Cursor mode (`cursor`, `limit`) → `meta: { nextCursor, hasMore }`
 *   - Offset mode (`page`, `limit`)   → `meta: { page, limit, total }`
 *
 * Sending both `cursor` and `page` is a 400 validation error.
 * Additional filters: `search` (case-insensitive name/email), `role` (enum).
 * Unknown query params are silently stripped (no `.strict()`) so future params
 * added by the frontend do not cause spurious 400 responses.
 */
export const ListUsersQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    cursor: z.string().trim().optional(),
    page: z.coerce.number().int().min(1).optional(),
    search: z.string().trim().optional(),
    role: z.nativeEnum(UserRole).optional(),
  })
  .strict()
  .refine(data => !(data.cursor && data.page !== undefined), {
    message: 'Use either cursor or page for pagination, not both.',
  });

/**
 * Body schema for `PATCH /api/users/me`.
 *
 * Business domain: self-service profile update. All fields optional so the
 * frontend can send only what changed. `companyName` is special — it updates
 * the linked Organization's name and is restricted to ADMIN / SUPER_ADMIN by
 * the service layer (not here, so the schema stays role-agnostic).
 */
export const UpdateCurrentUserBodySchema = z.object({
  fullName: z.string().trim().min(1).optional(),
  email: z.string().email().optional(),
  companyName: z.string().trim().min(1).optional(),
});

export type CreateUserBody = z.infer<typeof CreateUserBodySchema>;
export type ListUsersQuery = z.infer<typeof ListUsersQuerySchema>;
export type UpdateCurrentUserBody = z.infer<typeof UpdateCurrentUserBodySchema>;
