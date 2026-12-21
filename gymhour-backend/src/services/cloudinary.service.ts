import { v2 as cloudinary, UploadApiResponse } from 'cloudinary';
import { Readable } from 'stream';
import prisma, { systemPrisma } from '../models/Prisma.js';
import { getTenantContext } from './tenantContext.service.js';

cloudinary.config({
    cloud_name: process.env.CLOUDINARY_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_SECRET_KEY,
    secure: true,
});

// Los IDs de gimnasio se repiten entre entornos y varios comparten la misma cuenta de Cloudinary. Con una carpeta
// raíz propia (CLOUDINARY_FOLDER, por ejemplo "test"), un entorno de prueba guarda en test/tenants/<id>/ y nunca pisa
// lo de producción, que no la define y sigue en tenants/<id>/. En desarrollo, si falta o está vacía, se usa "dev".
const folderRoot = (): string => {
    const configured = (process.env.CLOUDINARY_FOLDER ?? '').trim().replace(/^\/+|\/+$/g, '');
    const root = configured || (process.env.NODE_ENV === 'development' ? 'dev' : '');
    return root ? `${root}/` : '';
};

export const tenantFolder = (tenantId: number): string => `${folderRoot()}tenants/${tenantId}/`;

// Archivo de la carpeta de un gimnasio, de cualquier entorno: se entrega firmado.
export const isTenantAsset = (publicId: string): boolean => /(?:^|\/)tenants\/\d+\//.test(publicId);

// Una base copiada de producción apunta a archivos reales: un entorno con carpeta propia los puede mostrar, pero
// nunca borrar.
const belongsToAnotherEnvironment = (publicId: string): boolean => {
    const root = folderRoot();
    if (!root || publicId.startsWith(root)) return false;
    console.warn('[cloudinary] no se borra un archivo de otro entorno');
    return true;
};

// Ahora acepta un folder opcional (por defecto 'users')
export const uploadImageBuffer = (
    buffer: Buffer,
    publicId: string,
    folder: string = 'users',
    tenantIdOverride?: number,
): Promise<UploadApiResponse> => {
    const tenantId = tenantIdOverride ?? getTenantContext().tenantId;
    const targetFolder = `${tenantFolder(tenantId)}${folder.replace(/^\/+|\/+$/g, '')}`;
    return new Promise((resolve, reject) => {
        const readable = new Readable();
        readable._read = () => { };
        readable.push(buffer);
        readable.push(null);

        const stream = cloudinary.uploader.upload_stream(
            {
                public_id: publicId,
                folder: targetFolder,
                type: 'authenticated',
                use_filename: true,
                unique_filename: false,
                overwrite: true
            },
            async (error, result) => {
                if (error) return reject(error);
                try {
                    const kind = folder === 'users' ? 'USER_AVATAR'
                        : folder === 'classes' ? 'CLASS_IMAGE'
                            : folder === 'branding' ? 'TENANT_LOGO'
                            : 'EXERCISE_MEDIA';
                    const mediaClient = tenantIdOverride ? systemPrisma : prisma;
                    await mediaClient.mediaAsset.upsert({
                        where: { cloudinaryPublicId: result!.public_id },
                        update: {
                            ...(tenantIdOverride ? { tenantId } : {}),
                            kind,
                            resourceType: result!.resource_type,
                            format: result!.format,
                            bytes: result!.bytes,
                        },
                        create: {
                            ...(tenantIdOverride ? { tenantId } : {}),
                            kind,
                            cloudinaryPublicId: result!.public_id,
                            resourceType: result!.resource_type,
                            format: result!.format,
                            bytes: result!.bytes,
                        },
                    });
                    resolve(result!);
                } catch (registryError) {
                    await cloudinary.uploader.destroy(result!.public_id, { type: 'authenticated' });
                    reject(registryError);
                }
            }
        );

        readable.pipe(stream);
    });
};

export const getImageUrl = (publicId: string, options?: Record<string, any>): string => {
    const isTenantPrivateAsset = isTenantAsset(publicId);
    return cloudinary.url(publicId, {
        secure: true,
        type: isTenantPrivateAsset ? 'authenticated' : 'upload',
        sign_url: isTenantPrivateAsset,
        ...options,
    });
};

// El logo identifica públicamente al gimnasio, pero conserva el mismo tipo de
// entrega autenticada que el resto de los assets del tenant.
export const getTenantLogoUrl = (publicId: string): string => {
    return cloudinary.url(publicId, {
        secure: true,
        type: 'authenticated',
        sign_url: true,
        transformation: [{ width: 360, height: 180, crop: 'limit', quality: 'auto', fetch_format: 'auto' }],
    });
};

export const getMedicalRecordUrl = (value: string): string => {
    if (/^https?:\/\//i.test(value)) return value;
    return getImageUrl(value, { resource_type: 'raw' });
};

export const deleteImage = async (publicId: string, tenantIdOverride?: number): Promise<void> => {
    const mediaClient = tenantIdOverride ? systemPrisma : prisma;
    const asset = await mediaClient.mediaAsset.findUnique({ where: { cloudinaryPublicId: publicId } });
    if (asset && tenantIdOverride && asset.tenantId !== tenantIdOverride) throw new Error('CROSS_TENANT_ASSET_DELETE_REJECTED');
    if (asset) {
        if (!belongsToAnotherEnvironment(publicId)) {
            await cloudinary.uploader.destroy(publicId, { type: 'authenticated', resource_type: asset.resourceType });
        }
        await mediaClient.mediaAsset.delete({ where: { id: asset.id } });
        return;
    }
    if (belongsToAnotherEnvironment(publicId)) return;
    // Compatibilidad temporal con assets legacy durante la migración copy-verify.
    await cloudinary.uploader.destroy(publicId);
};

export const deleteExternalAsset = async (publicId: string, resourceType: string = 'image'): Promise<void> => {
    if (belongsToAnotherEnvironment(publicId)) return;
    if (resourceType === 'tenant-prefix') {
        for (const type of ['image', 'raw', 'video']) {
            let nextCursor: string | undefined;
            do {
                const result = await cloudinary.api.delete_resources_by_prefix(publicId, {
                    type: 'authenticated', resource_type: type, ...(nextCursor ? { next_cursor: nextCursor } : {}),
                });
                nextCursor = result.next_cursor;
            } while (nextCursor);
        }
        return;
    }
    await cloudinary.uploader.destroy(publicId, { type: 'authenticated', resource_type: resourceType });
};
