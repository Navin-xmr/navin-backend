import { z } from 'zod';
import { OrganizationType } from '../../shared/types/user.js';

export const CreateOrganizationBodySchema = z.object({
  name: z.string().min(1, 'Name is required'),
  type: z.nativeEnum(OrganizationType),
  settings: z.record(z.string(), z.unknown()).optional(),
  /** On-chain company address (#1042) — set to provision the on-chain company role. */
  walletAddress: z.string().optional(),
});

export type CreateOrganizationInput = z.infer<typeof CreateOrganizationBodySchema>;

export const OrganizationIdParamSchema = z.object({
  id: z.string().min(1, 'ID is required'),
});

export type OrganizationIdParam = z.infer<typeof OrganizationIdParamSchema>;

export const UpdateOrganizationBodySchema = z.object({
  name: z.string().min(1).optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
});

export type UpdateOrganizationInput = z.infer<typeof UpdateOrganizationBodySchema>;

export const ListOrganizationsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export type ListOrganizationsQuery = z.infer<typeof ListOrganizationsQuerySchema>;
