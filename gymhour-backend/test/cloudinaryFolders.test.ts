// Cada entorno guarda en su propia carpeta de Cloudinary, y un entorno de prueba no puede tocar lo de producción.
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => ({
  config: vi.fn(), url: vi.fn((publicId: string) => publicId),
  uploader: { upload_stream: vi.fn(), destroy: vi.fn(async () => ({})) },
  api: { delete_resources_by_prefix: vi.fn(async () => ({})) },
}));
vi.mock('cloudinary', () => ({ v2: sdk }));
const db = vi.hoisted(() => ({ mediaAsset: { upsert: vi.fn(), findUnique: vi.fn(), delete: vi.fn() } }));
vi.mock('../src/models/Prisma.js', () => ({ default: db, systemPrisma: db }));

import { deleteExternalAsset, deleteImage, getImageUrl, tenantFolder, uploadImageBuffer } from '../src/services/cloudinary.service.js';

const uploadLogo = async () => {
  await uploadImageBuffer(Buffer.from('x'), 'logo-7', 'branding', 7);
  return sdk.uploader.upload_stream.mock.calls[0][0].folder;
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  sdk.uploader.upload_stream.mockImplementation((options: any, done: any) => {
    const stream = new Writable({ write(_chunk, _encoding, next) { next(); } });
    stream.on('finish', () => done(null, { public_id: `${options.folder}/${options.public_id}`, resource_type: 'image' }));
    return stream;
  });
});
afterEach(() => {
  delete process.env.CLOUDINARY_FOLDER;
  process.env.NODE_ENV = 'test';
  vi.restoreAllMocks();
});

describe('carpeta de Cloudinary por entorno', () => {
  it('producción no define la variable y sigue en la carpeta de siempre', async () => {
    process.env.NODE_ENV = 'production';
    expect(await uploadLogo()).toBe('tenants/7/branding');
    expect(tenantFolder(7)).toBe('tenants/7/');
  });

  it('con CLOUDINARY_FOLDER, el mismo gimnasio guarda en otra carpeta', async () => {
    process.env.CLOUDINARY_FOLDER = '/test/';
    expect(await uploadLogo()).toBe('test/tenants/7/branding');
  });

  it('en desarrollo, sin la variable, usa "dev" y tampoco pisa producción', async () => {
    process.env.NODE_ENV = 'development';
    expect(await uploadLogo()).toBe('dev/tenants/7/branding');
  });

  it('vacía, como viene en .env.example, es lo mismo que no tenerla', () => {
    process.env.NODE_ENV = 'development';
    for (const empty of ['', '  ', '/']) {
      process.env.CLOUDINARY_FOLDER = empty;
      expect(tenantFolder(7)).toBe('dev/tenants/7/');
    }
    process.env.NODE_ENV = 'production';
    expect(tenantFolder(7)).toBe('tenants/7/');
  });

  it('un entorno de prueba no borra archivos de producción, aunque su base los nombre', async () => {
    process.env.CLOUDINARY_FOLDER = 'test';
    db.mediaAsset.findUnique.mockResolvedValue({ id: 1, tenantId: 7, resourceType: 'image' });
    await deleteImage('tenants/7/branding/logo-7', 7);
    await deleteExternalAsset('tenants/7/', 'tenant-prefix');
    await deleteExternalAsset('users/avatar-viejo');
    expect(sdk.uploader.destroy).not.toHaveBeenCalled();
    expect(sdk.api.delete_resources_by_prefix).not.toHaveBeenCalled();

    await deleteImage('test/tenants/7/branding/logo-7', 7);
    await deleteExternalAsset('test/tenants/7/', 'tenant-prefix');
    expect(sdk.uploader.destroy).toHaveBeenCalledTimes(1);
    expect(sdk.api.delete_resources_by_prefix).toHaveBeenCalledTimes(3);
  });

  it('en producción se borra como siempre', async () => {
    db.mediaAsset.findUnique.mockResolvedValue(null);
    await deleteImage('users/avatar-viejo', 7);
    await deleteExternalAsset('tenants/7/', 'tenant-prefix');
    expect(sdk.uploader.destroy).toHaveBeenCalledWith('users/avatar-viejo');
    expect(sdk.api.delete_resources_by_prefix).toHaveBeenCalledTimes(3);
  });

  it('los archivos de cualquier entorno se muestran firmados', () => {
    getImageUrl('test/tenants/7/users/avatar');
    getImageUrl('tenants/7/users/avatar');
    getImageUrl('users/avatar-viejo');
    expect(sdk.url.mock.calls.map((call: any[]) => call[1].sign_url)).toEqual([true, true, false]);
  });
});
