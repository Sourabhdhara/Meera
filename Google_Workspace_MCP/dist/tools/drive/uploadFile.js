import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UserError } from 'fastmcp';
import { z } from 'zod';
import { getDriveClient } from '../../clients.js';

function resolveLocalUploadPath(rawPath) {
    let p = String(rawPath || '').trim();
    if (!p) return '';
    if (p.startsWith('~/') || p.startsWith('~\\')) {
        p = path.join(os.homedir(), p.slice(2));
    }
    const direct = path.resolve(p);
    if (fs.existsSync(direct)) return direct;
    if (!path.isAbsolute(p)) {
        for (const base of [os.homedir(), path.join(os.homedir(), 'OneDrive')]) {
            for (const sub of ['', 'Desktop', 'Documents', 'Downloads', 'Pictures']) {
                const cand = sub ? path.join(base, sub, p) : path.join(base, p);
                if (fs.existsSync(cand)) return cand;
            }
        }
    }
    return direct;
}

export function register(server) {
    server.addTool({
        name: 'uploadFile',
        description: 'Uploads a local file from the computer to Google Drive, optionally into a specific parent folder.',
        parameters: z.object({
            localPath: z.string().min(1).describe('Local file path to upload.'),
            name: z.string().optional().describe('Optional file name in Google Drive (defaults to local filename).'),
            folderId: z.string().optional().describe('Optional Google Drive parent folder ID.'),
            mimeType: z.string().optional().describe('Optional MIME type (auto-detected if omitted).'),
        }),
        execute: async (args) => {
            const drive = await getDriveClient();
            const resolved = resolveLocalUploadPath(args.localPath);
            if (!resolved || !fs.existsSync(resolved)) {
                throw new UserError(`Local file not found: ${args.localPath}`);
            }
            const fileName = args.name || path.basename(resolved);
            const requestBody = {
                name: fileName,
                ...(args.folderId ? { parents: [args.folderId] } : {}),
            };
            const res = await drive.files.create({
                requestBody,
                media: {
                    ...(args.mimeType ? { mimeType: args.mimeType } : {}),
                    body: fs.createReadStream(resolved),
                },
                fields: 'id, name, mimeType, webViewLink',
                supportsAllDrives: true,
            });
            return JSON.stringify(res.data, null, 2);
        },
    });
}
