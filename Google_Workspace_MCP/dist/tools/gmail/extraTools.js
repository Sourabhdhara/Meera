import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { getGmailClient } from '../../clients.js';
import { findHeaderValue } from './helpers.js';

export function register(server) {
    server.addTool({
        name: 'createLabel',
        description: 'Creates a new Gmail label.',
        parameters: z.object({
            name: z.string().min(1).describe('Name of the new Gmail label.'),
            labelListVisibility: z.enum(['labelShow', 'labelShowIfUnread', 'labelHide']).optional(),
            messageListVisibility: z.enum(['show', 'hide']).optional(),
        }),
        execute: async (args) => {
            const gmail = await getGmailClient();
            const res = await gmail.users.labels.create({
                userId: 'me',
                requestBody: {
                    name: args.name,
                    labelListVisibility: args.labelListVisibility || 'labelShow',
                    messageListVisibility: args.messageListVisibility || 'show',
                },
            });
            return JSON.stringify(res.data, null, 2);
        },
    });

    server.addTool({
        name: 'deleteLabel',
        description: 'Deletes a custom Gmail label by its label ID.',
        parameters: z.object({
            labelId: z.string().min(1).describe('Gmail label ID to delete.'),
        }),
        execute: async (args) => {
            const gmail = await getGmailClient();
            await gmail.users.labels.delete({ userId: 'me', id: args.labelId });
            return JSON.stringify({ success: true, deletedLabelId: args.labelId });
        },
    });

    server.addTool({
        name: 'listCategories',
        description: 'Lists standard Gmail inbox categories.',
        parameters: z.object({}),
        execute: async () => {
            return JSON.stringify({
                categories: ['CATEGORY_PERSONAL', 'CATEGORY_SOCIAL', 'CATEGORY_PROMOTIONS', 'CATEGORY_UPDATES', 'CATEGORY_FORUMS'],
            }, null, 2);
        },
    });

    server.addTool({
        name: 'exportMessagesCsv',
        description: 'Exports matching Gmail messages (id, date, from, to, subject, snippet) to a CSV file.',
        parameters: z.object({
            query: z.string().optional().describe('Gmail search query (e.g. "is:unread").'),
            maxResults: z.number().int().min(1).max(100).optional().describe('Max messages to export (default 25).'),
            savePath: z.string().optional().describe('Output CSV file path (defaults to Desktop/gmail_export.csv).'),
        }),
        execute: async (args) => {
            const gmail = await getGmailClient();
            const list = await gmail.users.messages.list({
                userId: 'me',
                q: args.query || '',
                maxResults: args.maxResults || 25,
            });
            const msgs = list.data.messages || [];
            const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
            const rows = ['id,date,from,to,subject,snippet'];
            for (const m of msgs) {
                const full = await gmail.users.messages.get({
                    userId: 'me',
                    id: m.id,
                    format: 'metadata',
                    metadataHeaders: ['Date', 'From', 'To', 'Subject'],
                });
                const hdrs = full.data.payload?.headers || [];
                rows.push([
                    esc(m.id),
                    esc(findHeaderValue(hdrs, 'Date')),
                    esc(findHeaderValue(hdrs, 'From')),
                    esc(findHeaderValue(hdrs, 'To')),
                    esc(findHeaderValue(hdrs, 'Subject')),
                    esc(full.data.snippet || ''),
                ].join(','));
            }
            const outPath = args.savePath
                ? path.resolve(args.savePath.startsWith('~/') ? path.join(os.homedir(), args.savePath.slice(2)) : args.savePath)
                : path.join(os.homedir(), 'Desktop', 'gmail_export.csv');
            fs.mkdirSync(path.dirname(outPath), { recursive: true });
            fs.writeFileSync(outPath, rows.join('\n'), 'utf8');
            return JSON.stringify({ success: true, count: msgs.length, filePath: outPath }, null, 2);
        },
    });
}
