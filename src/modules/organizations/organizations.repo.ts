import { OrganizationModel } from './organizations.model.js';
import { offsetSkip } from '../../shared/utils/pagination.js';
import type { IOrganization, OrganizationType } from '../../shared/types/user.js';

export const ORGANIZATIONS_DEFAULT_LIMIT = 20;
export const ORGANIZATIONS_MAX_LIMIT = 100;

export interface ListOrganizationsParams {
  page?: number;
  limit?: number;
}

export interface ListOrganizationsResult {
  data: IOrganization[];
  total: number;
  page: number;
  limit: number;
}

export async function createOrganization(input: {
  name: string;
  type: OrganizationType;
  settings?: Record<string, unknown>;
  walletAddress?: string;
}): Promise<IOrganization> {
  return OrganizationModel.create(input);
}

export async function findOrganizationById(id: string): Promise<IOrganization | null> {
  return OrganizationModel.findById(id).lean();
}

export async function findOrganizationByName(name: string): Promise<IOrganization | null> {
  return OrganizationModel.findOne({ name }).lean();
}

export async function listOrganizations(
  params: ListOrganizationsParams = {}
): Promise<ListOrganizationsResult> {
  const page = Math.max(1, Math.trunc(params.page ?? 1));
  const limit = Math.min(
    ORGANIZATIONS_MAX_LIMIT,
    Math.max(1, Math.trunc(params.limit ?? ORGANIZATIONS_DEFAULT_LIMIT))
  );

  const [data, total] = await Promise.all([
    OrganizationModel.find()
      .sort({ createdAt: -1, _id: -1 })
      .skip(offsetSkip(page, limit))
      .limit(limit)
      .lean<IOrganization[]>(),
    OrganizationModel.countDocuments(),
  ]);

  return { data, total, page, limit };
}

export async function updateOrganization(
  id: string,
  updates: Partial<IOrganization>
): Promise<IOrganization | null> {
  return OrganizationModel.findByIdAndUpdate(id, updates, { new: true }).lean();
}

export async function deleteOrganization(id: string): Promise<IOrganization | null> {
  return OrganizationModel.findByIdAndUpdate(id, { deletedAt: new Date() }, { new: true }).lean();
}
