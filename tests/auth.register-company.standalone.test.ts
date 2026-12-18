import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import mongoose from 'mongoose';
import { UserModel, OrganizationModel } from '../src/modules/users/users.model.js';
import { registerCompany } from '../src/modules/auth/auth.service.js';

const companyInput = {
  companyName: 'Standalone Registration Corp',
  industry: 'Logistics',
  country: 'US',
  companySize: '10-50',
  adminName: 'Admin User',
  email: 'admin@standalone-registration.test',
  password: 'SecurePassword123',
};

describe('registerCompany on standalone MongoDB', () => {
  beforeAll(async () => {
    if (mongoose.connection.readyState === 0 && process.env.MONGO_URI) {
      await mongoose.connect(process.env.MONGO_URI);
    }
  });

  beforeEach(async () => {
    await Promise.all([UserModel.deleteMany({}), OrganizationModel.deleteMany({})]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('creates the organization and admin user without a transaction', async () => {
    const result = await registerCompany(companyInput);

    expect(result.user.email).toBe(companyInput.email);
    expect(await OrganizationModel.countDocuments({ name: companyInput.companyName })).toBe(1);
    expect(await UserModel.countDocuments({ email: companyInput.email })).toBe(1);
  });

  it('removes the organization if the user write fails', async () => {
    jest
      .spyOn(UserModel, 'create')
      .mockRejectedValueOnce(new Error('simulated user persistence failure'));

    await expect(registerCompany(companyInput)).rejects.toMatchObject({
      statusCode: 500,
      code: 'ERR_INTERNAL_SERVER_ERROR',
    });
    expect(await OrganizationModel.countDocuments({ name: companyInput.companyName })).toBe(0);
    expect(await UserModel.countDocuments({ email: companyInput.email })).toBe(0);
  });
});
