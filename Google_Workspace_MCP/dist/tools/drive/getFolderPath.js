import { z } from 'zod';
import { getDriveClient } from '../../clients.js';

export function register(server) {
    server.addTool({
        name: 'getFolderPath',
        description: 'Resolves the full breadcrumb path of a Google Drive file or folder up to My Drive.',
        parameters: z.object({
            fileId: z.string().min(1).describe('Google Drive file or folder ID.'),
        }),
        execute: async (args) => {
            const drive = await getDriveClient();
            const parts = [];
            let currentId = args.fileId;
            for (let i = 0; i < 20 && currentId; i++) {
                const res = await drive.files.get({
                    fileId: currentId,
                    fields: 'id, name, parents',
                    supportsAllDrives: true,
                });
                parts.unshift({ id: res.data.id, name: res.data.name });
                currentId = res.data.parents?.[0] || null;
            }
            return JSON.stringify({
                path: parts.map((p) => p.name).join('/'),
                segments: parts,
            }, null, 2);
        },
    });
}
