import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UserError } from 'fastmcp';
import { z } from 'zod';
import { getGmailClient } from '../../clients.js';
import { prepareMimeRequest, buildMimeMessage, attachmentContentType } from './helpers.js';

function resolveLocalPath(rawPath) {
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
        name: 'sendEmail',
        description: 'Sends a plain-text email from the authenticated Gmail account. Supports cc/bcc and optional threading by passing replyToMessageId (which copies threadId and sets In-Reply-To/References so the reply lands in the same thread).',
        parameters: z.strictObject({
            to: z
                .union([z.string(), z.array(z.string()).min(1)])
                .describe('Recipient email address, or an array of recipient email addresses.'),
            subject: z.string().describe('Email subject line.'),
            body: z.string().describe('Plain-text body of the email.'),
            cc: z.array(z.string()).optional().describe('Optional list of Cc recipients.'),
            bcc: z.array(z.string()).optional().describe('Optional list of Bcc recipients.'),
            replyToMessageId: z
                .string()
                .optional()
                .describe('Optional Gmail message ID to reply to. When set, the new email is threaded with the original and uses In-Reply-To/References headers.'),
            attachments: z
                .array(z.string())
                .optional()
                .describe('Optional list of local file paths to attach to the email.'),
        }),
        execute: async (args, { log }) => {
            const gmail = await getGmailClient();
            try {
                const { message, toList } = await prepareMimeRequest(gmail, args);
                if (Array.isArray(args.attachments) && args.attachments.length > 0) {
                    const loaded = args.attachments.map((raw) => {
                        const resolved = resolveLocalPath(raw);
                        if (!resolved || !fs.existsSync(resolved)) {
                            throw new UserError(`Attachment file not found: ${raw}`);
                        }
                        const filename = path.basename(resolved);
                        return {
                            filename,
                            contentType: attachmentContentType(filename),
                            content: fs.readFileSync(resolved),
                        };
                    });
                    const rawMime = buildMimeMessage({
                        to: toList,
                        cc: args.cc,
                        bcc: args.bcc,
                        subject: args.subject,
                        body: args.body,
                        attachments: loaded,
                    });
                    message.raw = Buffer.from(rawMime).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
                }
                log.info(`Sending Gmail message to ${toList.join(', ')}${args.replyToMessageId ? ` (reply to ${args.replyToMessageId})` : ''}`);
                const send = await gmail.users.messages.send({
                    userId: 'me',
                    requestBody: message,
                });
                return JSON.stringify({
                    success: true,
                    id: send.data.id,
                    threadId: send.data.threadId,
                    labelIds: send.data.labelIds ?? [],
                    to: toList,
                    subject: args.subject,
                    message: `Email sent to ${toList.join(', ')}.`,
                }, null, 2);
            }
            catch (error) {
                log.error(`Error sending Gmail message: ${error.message || error}`);
                if (error.code === 401)
                    throw new UserError('Gmail authorization failed. Re-authorize to grant the gmail.modify scope.');
                if (error.code === 403)
                    throw new UserError('Permission denied. The account does not have permission to send mail via this OAuth client.');
                if (error.code === 400)
                    throw new UserError(`Gmail rejected the message: ${error.message || 'Bad request'}`);
                throw new UserError(`Failed to send email: ${error.message || 'Unknown error'}`);
            }
        },
    });
}
