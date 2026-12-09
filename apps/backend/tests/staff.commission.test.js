import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  afterEach,
  vi,
} from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import bcryptjs from 'bcryptjs';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

import app from '../server.js';
import { User } from '../models/User.js';
import { getAuthHeadersForUser } from './helpers/auth.js';

let mongoServer;

const createUser = async (data) => {
  const password = await bcryptjs.hash('test123456', 10);

  return User.create({
    email: data.email,
    password,
    name: data.name,
    role: data.role,
    owner_id: data.owner_id ?? null,
  });
};

beforeAll(async () => {
  process.env.JWT_SECRET =
    process.env.JWT_SECRET || 'test_secret_key';

  mongoServer = await MongoMemoryReplSet.create({
    binary: { version: '7.0.14' },
    replSet: { count: 1 },
    instanceOpts: [{ launchTimeout: 60000 }],
  });

  await mongoose.connect(mongoServer.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();

  if (mongoServer) {
    await mongoServer.stop();
  }
});

afterEach(async () => {
  const collections = mongoose.connection.collections;

  for (const key in collections) {
    await collections[key].deleteMany({});
  }

  vi.clearAllMocks();
});

describe('PATCH /api/staff/:id/commission', () => {
  it('permite al propietario actualizar la comisión de su empleado', async () => {
    const owner = await createUser({
      email: 'owner@test.com',
      name: 'Business Owner',
      role: 'TENANT_OWNER',
    });

    const employee = await createUser({
      email: 'employee@test.com',
      name: 'Employee',
      role: 'employee',
      owner_id: owner._id,
    });

    const headers = getAuthHeadersForUser(
      owner._id,
      'TENANT_OWNER'
    );

    const response = await request(app)
      .patch(`/api/staff/${employee._id}/commission`)
      .set(headers)
      .send({ commission_percentage: '12.50' });

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.employee.commission_percentage).toBe('12.5');

    const employeeInDb = await User.findById(employee._id);

    expect(employeeInDb.commission_percentage).toBeInstanceOf(
      mongoose.Types.Decimal128
    );
    expect(employeeInDb.commission_percentage.toString()).toBe('12.5');
    expect(employeeInDb.tokenVersion).toBe(0);
  });

  it('rechaza a ADMIN aunque tenga un JWT válido', async () => {
    const admin = await createUser({
      email: 'admin@test.com',
      name: 'Administrator',
      role: 'admin',
    });

    const owner = await createUser({
      email: 'owner-admin-test@test.com',
      name: 'Owner',
      role: 'TENANT_OWNER',
    });

    const employee = await createUser({
      email: 'employee-admin-test@test.com',
      name: 'Employee',
      role: 'employee',
      owner_id: owner._id,
    });

    const headers = getAuthHeadersForUser(admin._id, 'admin');

    const response = await request(app)
      .patch(`/api/staff/${employee._id}/commission`)
      .set(headers)
      .send({ commission_percentage: '15.00' });

    expect(response.status).toBe(403);

    const employeeInDb = await User.findById(employee._id);
    expect(employeeInDb.commission_percentage.toString()).toBe('0.00');
  });

  it('rechaza a EMPLOYEE aunque tenga un JWT válido', async () => {
    const owner = await createUser({
      email: 'owner-employee-test@test.com',
      name: 'Owner',
      role: 'TENANT_OWNER',
    });

    const employee = await createUser({
      email: 'employee-actor@test.com',
      name: 'Employee Actor',
      role: 'employee',
      owner_id: owner._id,
    });

    const targetEmployee = await createUser({
      email: 'employee-target@test.com',
      name: 'Target Employee',
      role: 'employee',
      owner_id: owner._id,
    });

    const headers = getAuthHeadersForUser(
      employee._id,
      'employee',
      { ownerId: owner._id }
    );

    const response = await request(app)
      .patch(`/api/staff/${targetEmployee._id}/commission`)
      .set(headers)
      .send({ commission_percentage: '15.00' });

    expect(response.status).toBe(403);

    const employeeInDb = await User.findById(targetEmployee._id);
    expect(employeeInDb.commission_percentage.toString()).toBe('0.00');
  });

  it('impide que un propietario modifique empleados de otro negocio', async () => {
    const ownerA = await createUser({
      email: 'owner-a@test.com',
      name: 'Owner A',
      role: 'TENANT_OWNER',
    });

    const ownerB = await createUser({
      email: 'owner-b@test.com',
      name: 'Owner B',
      role: 'TENANT_OWNER',
    });

    const employeeB = await createUser({
      email: 'employee-b@test.com',
      name: 'Employee B',
      role: 'employee',
      owner_id: ownerB._id,
    });

    const headers = getAuthHeadersForUser(
      ownerA._id,
      'TENANT_OWNER'
    );

    const response = await request(app)
      .patch(`/api/staff/${employeeB._id}/commission`)
      .set(headers)
      .send({ commission_percentage: '20.00' });

    expect(response.status).toBe(404);

    const employeeInDb = await User.findById(employeeB._id);
    expect(employeeInDb.commission_percentage.toString()).toBe('0.00');
  });

  it.each([
    ['porcentaje negativo', '-1'],
    ['porcentaje superior a 100', '100.01'],
    ['más de dos decimales', '12.555'],
    ['valor numérico en lugar de string', 12.5],
    ['campo adicional no permitido', {
      commission_percentage: '12.50',
      role: 'TENANT_OWNER',
    }],
  ])('rechaza una entrada inválida: %s', async (_description, body) => {
    const owner = await createUser({
      email: 'validation-owner@test.com',
      name: 'Validation Owner',
      role: 'TENANT_OWNER',
    });

    const employee = await createUser({
      email: 'validation-employee@test.com',
      name: 'Validation Employee',
      role: 'employee',
      owner_id: owner._id,
    });

    const headers = getAuthHeadersForUser(
      owner._id,
      'TENANT_OWNER'
    );

    const payload =
      typeof body === 'object'
        ? body
        : { commission_percentage: body };

    const response = await request(app)
      .patch(`/api/staff/${employee._id}/commission`)
      .set(headers)
      .send(payload);

    expect(response.status).toBe(400);

    const employeeInDb = await User.findById(employee._id);
    expect(employeeInDb.commission_percentage.toString()).toBe('0.00');
  });

  it('rechaza un ID de empleado con formato inválido', async () => {
    const owner = await createUser({
      email: 'invalid-id-owner@test.com',
      name: 'Owner',
      role: 'TENANT_OWNER',
    });

    const headers = getAuthHeadersForUser(
      owner._id,
      'TENANT_OWNER'
    );

    const response = await request(app)
      .patch('/api/staff/invalid-id/commission')
      .set(headers)
      .send({ commission_percentage: '10.00' });

    expect(response.status).toBe(400);
  });
});
